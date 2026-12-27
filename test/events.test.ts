import { describe, expect, it } from "vitest";
import { MCP_EVENTS_EXTENSION_ID, computeHmacSha256Hex } from "../src/events.js";
import { createApp } from "../src/index.js";
import type { Env } from "../src/types.js";

function createMemoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

async function seedAccessToken(kv: KVNamespace, token: string, clientId: string): Promise<void> {
  await kv.put(
    `oauth:access:${token}`,
    JSON.stringify({
      client_id: clientId,
      scope: "github:write",
      issued_at: Math.floor(Date.now() / 1000),
    }),
  );
}

async function postMcp(
  app: ReturnType<typeof createApp>,
  env: Env,
  token: string,
  body: Record<string, unknown>,
) {
  const res = await app.fetch(
    new Request("https://github-mcp.example.workers.dev/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("GitHub Webhook ingestion + MCP Events (SEP-3415)", () => {
  it("advertises io.modelcontextprotocol/events capability in initialize response", async () => {
    const kv = createMemoryKv();
    await seedAccessToken(kv, "tok_init", "client_init");
    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_TOKEN: "ghp_mock",
      OWNER_CODE: "secret",
      ALLOWED_REPOS: "f4ah6o/*",
    };
    const app = createApp();

    const { status, json } = await postMcp(app, env, "tok_init", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });

    expect(status).toBe(200);
    const result = json.result as {
      capabilities: { extensions?: Record<string, { modes: string[]; eventTypes: string[] }> };
    };
    const eventsCap = result.capabilities.extensions?.[MCP_EVENTS_EXTENSION_ID];
    expect(eventsCap).toBeDefined();
    expect(eventsCap?.modes).toEqual(["webhook", "poll"]);
    expect(eventsCap?.eventTypes).toContain("github.workflow_run.completed");
  });

  it("enforces GITHUB_WEBHOOK_SECRET, HMAC-SHA256 signature, ping, and ALLOWED_REPOS", async () => {
    const kv = createMemoryKv();
    const app = createApp();
    const webhookUrl = "https://github-mcp.example.workers.dev/webhooks/github";

    // 1. Fail closed when GITHUB_WEBHOOK_SECRET is missing
    const unconfiguredEnv: Env = {
      OAUTH_KV: kv,
      GITHUB_TOKEN: "ghp_mock",
      OWNER_CODE: "secret",
      ALLOWED_REPOS: "f4ah6o/*",
    };
    const res503 = await app.fetch(
      new Request(webhookUrl, { method: "POST", body: "{}" }),
      unconfiguredEnv,
    );
    expect(res503.status).toBe(503);

    const env: Env = {
      ...unconfiguredEnv,
      GITHUB_WEBHOOK_SECRET: "super-secret-webhook-key",
    };

    // 2. Reject invalid signature
    const badSigRes = await app.fetch(
      new Request(webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "ping",
          "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
        },
        body: JSON.stringify({ zen: "Keep it logically awesome." }),
      }),
      env,
    );
    expect(badSigRes.status).toBe(401);

    // 3. Accept valid ping event
    const pingBody = JSON.stringify({ zen: "Keep it logically awesome." });
    const pingSig = await computeHmacSha256Hex(env.GITHUB_WEBHOOK_SECRET ?? "", pingBody);
    const pingRes = await app.fetch(
      new Request(webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "ping",
          "x-hub-signature-256": `sha256=${pingSig}`,
        },
        body: pingBody,
      }),
      env,
    );
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({
      ok: true,
      event: "ping",
      zen: "Keep it logically awesome.",
    });

    // 4. Block repository outside ALLOWED_REPOS
    const blockedBody = JSON.stringify({
      action: "completed",
      repository: { full_name: "evil-org/other-repo" },
      workflow_run: { id: 1, name: "CI", status: "completed", conclusion: "success" },
    });
    const blockedSig = await computeHmacSha256Hex(env.GITHUB_WEBHOOK_SECRET ?? "", blockedBody);
    const blockedRes = await app.fetch(
      new Request(webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "deliv-blocked-1",
          "x-hub-signature-256": `sha256=${blockedSig}`,
        },
        body: blockedBody,
      }),
      env,
    );
    expect(blockedRes.status).toBe(403);
  });

  it("delivers signed webhook notifications, supports cursor polling, and isolates clients", async () => {
    const kv = createMemoryKv();
    await seedAccessToken(kv, "tok_a", "client_a");
    await seedAccessToken(kv, "tok_b", "client_b");

    const deliveredRequests: Array<{ url: string; headers: Headers; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      const headers = new Headers(init?.headers);
      deliveredRequests.push({ url, headers, body });
      if (url.includes("failing.example.com")) {
        return new Response("upstream error", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    };

    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_TOKEN: "ghp_mock",
      OWNER_CODE: "secret",
      ALLOWED_REPOS: "f4ah6o/*",
      GITHUB_WEBHOOK_SECRET: "gh-webhook-secret-123456",
    };

    const app = createApp({ fetchImpl: mockFetch });

    // 1. Reject insecure / SSRF webhook URLs and disallowed repo filters
    const ssrfRes = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 1,
      method: "events/subscribe",
      params: {
        mode: "webhook",
        eventTypes: ["github.workflow_run.completed"],
        webhook: { url: "https://127.0.0.1/hook" },
      },
    });
    expect(ssrfRes.json.error).toBeDefined();

    const ipv6SsrfRes = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 12,
      method: "events/subscribe",
      params: {
        mode: "webhook",
        eventTypes: ["github.workflow_run.completed"],
        webhook: { url: "https://[::ffff:127.0.0.1]/hook" },
      },
    });
    expect(ipv6SsrfRes.json.error).toBeDefined();

    const disallowedRepoSub = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 2,
      method: "events/subscribe",
      params: {
        mode: "poll",
        filter: { repo: "other/repo" },
      },
    });
    expect(disallowedRepoSub.json.error).toBeDefined();

    // 2. Client A subscribes in webhook mode (healthy) + poll mode
    const webhookSubRes = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 3,
      method: "events/subscribe",
      params: {
        mode: "webhook",
        eventTypes: ["github.workflow_run.*"],
        filter: { repo: "f4ah6o/gemini-github-mcp", branch: "gemini/feature" },
        webhook: { url: "https://agent.example.com/mcp-events" },
      },
    });
    const webhookSub = webhookSubRes.json.result as {
      subscriptionId: string;
      secret: string;
      mode: string;
    };
    expect(webhookSub.mode).toBe("webhook");
    expect(webhookSub.secret.startsWith("whsec_")).toBe(true);

    const pollSubRes = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 4,
      method: "events/subscribe",
      params: {
        mode: "poll",
        eventTypes: ["github.workflow_run.completed"],
        filter: { repo: "f4ah6o/gemini-github-mcp", conclusion: "failure" },
      },
    });
    const pollSub = pollSubRes.json.result as { subscriptionId: string };
    expect(pollSub.subscriptionId).toBeTruthy();

    // 3. Client B subscribes to a failing webhook URL (must not block Client A)
    await postMcp(app, env, "tok_b", {
      jsonrpc: "2.0",
      id: 5,
      method: "events/subscribe",
      params: {
        mode: "webhook",
        eventTypes: ["*"],
        webhook: { url: "https://failing.example.com/hook", secret: "client-b-shared-secret-123" },
      },
    });

    // 4. Send a GitHub workflow_run completed (failure) webhook
    const wfPayload = JSON.stringify({
      action: "completed",
      repository: { full_name: "f4ah6o/gemini-github-mcp" },
      workflow_run: {
        id: 88001,
        workflow_id: 12,
        name: "CI",
        status: "completed",
        conclusion: "failure",
        head_branch: "gemini/feature",
        head_sha: "abc123def456",
        event: "pull_request",
        run_number: 42,
        html_url: "https://github.com/f4ah6o/gemini-github-mcp/actions/runs/88001",
        actor: { login: "f4ah6o" },
      },
    });
    const wfSig = await computeHmacSha256Hex(env.GITHUB_WEBHOOK_SECRET ?? "", wfPayload);
    const ingestRes = await app.fetch(
      new Request("https://github-mcp.example.workers.dev/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "delivery-88001",
          "x-hub-signature-256": `sha256=${wfSig}`,
        },
        body: wfPayload,
      }),
      env,
    );
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as {
      accepted: boolean;
      event_id: string;
      event_type: string;
      delivered_count: number;
      failed_count: number;
    };
    expect(ingestJson.accepted).toBe(true);
    expect(ingestJson.event_type).toBe("github.workflow_run.completed");
    expect(ingestJson.delivered_count).toBe(1);
    expect(ingestJson.failed_count).toBe(1);

    // Verify signed webhook delivery to Client A
    const clientADelivery = deliveredRequests.find((r) =>
      r.url.includes("agent.example.com/mcp-events"),
    );
    expect(clientADelivery).toBeDefined();
    const expectedDeliverySig = await computeHmacSha256Hex(
      webhookSub.secret,
      clientADelivery?.body ?? "",
    );
    expect(clientADelivery?.headers.get("x-mcp-signature-256")).toBe(
      `sha256=${expectedDeliverySig}`,
    );
    expect(clientADelivery?.headers.get("x-mcp-subscription-id")).toBe(webhookSub.subscriptionId);

    // 5. Duplicate delivery is ignored idempotently
    const dupRes = await app.fetch(
      new Request("https://github-mcp.example.workers.dev/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "delivery-88001",
          "x-hub-signature-256": `sha256=${wfSig}`,
        },
        body: wfPayload,
      }),
      env,
    );
    expect(dupRes.status).toBe(200);
    expect(((await dupRes.json()) as { duplicate?: boolean }).duplicate).toBe(true);

    // 6. Client A polls with subscriptionId and gets the event, then polls again with nextCursor -> empty
    const poll1 = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 6,
      method: "events/poll",
      params: { subscriptionId: pollSub.subscriptionId },
    });
    const poll1Result = poll1.json.result as {
      events: Array<{ id: string; type: string; data: { run_id: number; conclusion: string } }>;
      nextCursor: string;
      hasMore: boolean;
    };
    expect(poll1Result.events).toHaveLength(1);
    expect(poll1Result.events[0]?.type).toBe("github.workflow_run.completed");
    expect(poll1Result.events[0]?.data.run_id).toBe(88001);
    expect(poll1Result.events[0]?.data.conclusion).toBe("failure");
    expect(poll1Result.hasMore).toBe(false);

    const poll2 = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 7,
      method: "events/poll",
      params: { subscriptionId: pollSub.subscriptionId, cursor: poll1Result.nextCursor },
    });
    expect((poll2.json.result as { events: unknown[] }).events).toHaveLength(0);

    // 7. Client isolation: Client B cannot poll or unsubscribe Client A's subscription
    const crossPoll = await postMcp(app, env, "tok_b", {
      jsonrpc: "2.0",
      id: 8,
      method: "events/poll",
      params: { subscriptionId: pollSub.subscriptionId },
    });
    expect(crossPoll.json.error).toBeDefined();

    const crossUnsub = await postMcp(app, env, "tok_b", {
      jsonrpc: "2.0",
      id: 9,
      method: "events/unsubscribe",
      params: { subscriptionId: pollSub.subscriptionId },
    });
    expect(crossUnsub.json.error).toBeDefined();

    // 8. Client A lists subscriptions (secrets omitted) and unsubscribes
    const listRes = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 10,
      method: "events/list",
      params: {},
    });
    const subs = (listRes.json.result as { subscriptions: Array<Record<string, unknown>> })
      .subscriptions;
    expect(subs).toHaveLength(2);
    expect(subs[0]?.webhookSecret).toBeUndefined();
    expect(subs[0]?.secret).toBeUndefined();

    const unsubRes = await postMcp(app, env, "tok_a", {
      jsonrpc: "2.0",
      id: 11,
      method: "events/unsubscribe",
      params: { subscriptionId: pollSub.subscriptionId },
    });
    expect((unsubRes.json.result as { unsubscribed: boolean }).unsubscribed).toBe(true);
  });
});
