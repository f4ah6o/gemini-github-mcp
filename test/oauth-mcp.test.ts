import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import type { Env } from "../src/types.js";

function createSingleFileStoredZip(name: string, content: string): Uint8Array {
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(name);
  const data = encoder.encode(content);
  const localHeader = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(localHeader.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint32(18, data.length, true);
  lv.setUint32(22, data.length, true);
  lv.setUint16(26, nameBytes.length, true);
  localHeader.set(nameBytes, 30);

  const cdHeader = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(cdHeader.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint32(20, data.length, true);
  cv.setUint32(24, data.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cdHeader.set(nameBytes, 46);

  const cdOffset = localHeader.length + data.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cdHeader.length, true);
  ev.setUint32(16, cdOffset, true);

  const out = new Uint8Array(cdOffset + cdHeader.length + eocd.length);
  out.set(localHeader, 0);
  out.set(data, localHeader.length);
  out.set(cdHeader, cdOffset);
  out.set(eocd, cdOffset + cdHeader.length);
  return out;
}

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

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  let binary = "";
  for (const b of digest) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function parseSseOrJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  const last = dataLines[dataLines.length - 1];
  if (!last) throw new Error(`No JSON payload found in MCP response: ${text}`);
  return JSON.parse(last);
}

describe("OAuth 2.0 + MCP integration flow", () => {
  it("completes Discovery -> DCR -> Owner Code Authorize -> PKCE Token -> Non-rotating Refresh -> MCP tools", async () => {
    const kv = createMemoryKv();
    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_TOKEN: "ghp_mock",
      OWNER_CODE: "my-super-secret-owner-code",
      ALLOWED_REPOS: "f4ah6o/*",
      ALLOWED_BRANCH_PREFIX: "gemini/",
      PROTECTED_BRANCHES: "main,master",
      ACCESS_TOKEN_TTL_SECONDS: "2592000",
    };

    const mockGitHubFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname === "/user") {
        return new Response(JSON.stringify({ login: "f4ah6o" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.pathname === "/user/repos") {
        return new Response(
          JSON.stringify({
            full_name: "f4ah6o/new-project",
            name: "new-project",
            owner: { login: "f4ah6o" },
            private: true,
            description: "Created via MCP",
            default_branch: "main",
            html_url: "https://github.com/f4ah6o/new-project",
            clone_url: "https://github.com/f4ah6o/new-project.git",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls") {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: "docs: update",
              state: "open",
              draft: false,
              html_url: "https://github.com/f4ah6o/demo/pull/42",
              head: { ref: "gemini/docs", sha: "abc123" },
              base: { ref: "main" },
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/42") {
        return new Response(
          JSON.stringify({
            number: 42,
            title: "docs: update",
            state: "open",
            draft: false,
            merged: false,
            html_url: "https://github.com/f4ah6o/demo/pull/42",
            head: { ref: "gemini/docs", sha: "abc123", repo: { full_name: "f4ah6o/demo" } },
            base: { ref: "main" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/43") {
        return new Response(
          JSON.stringify({
            number: 43,
            title: "draft pr",
            state: "open",
            draft: true,
            merged: false,
            html_url: "https://github.com/f4ah6o/demo/pull/43",
            head: { ref: "gemini/draft", sha: "def456", repo: { full_name: "f4ah6o/demo" } },
            base: { ref: "main" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/44") {
        return new Response(
          JSON.stringify({
            number: 44,
            title: "external fork pr",
            state: "open",
            draft: false,
            merged: false,
            html_url: "https://github.com/f4ah6o/demo/pull/44",
            head: { ref: "patch-1", sha: "fed987", repo: { full_name: "attacker/demo" } },
            base: { ref: "main" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "PUT" && url.pathname === "/repos/f4ah6o/demo/pulls/42/merge") {
        return new Response(
          JSON.stringify({
            sha: "merged-sha-42",
            merged: true,
            message: "Pull Request successfully merged",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/git/refs/heads/gemini/docs") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/45") {
        return new Response(
          JSON.stringify({
            number: 45,
            title: "already closed pr",
            state: "closed",
            draft: false,
            merged: false,
            html_url: "https://github.com/f4ah6o/demo/pull/45",
            head: { ref: "gemini/closed", sha: "aaa111", repo: { full_name: "f4ah6o/demo" } },
            base: { ref: "main" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/issues/43/comments") {
        return new Response(
          JSON.stringify({
            id: 701,
            html_url: "https://github.com/f4ah6o/demo/pull/43#issuecomment-701",
            created_at: "2026-12-12T00:00:00Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/pulls/43") {
        return new Response(
          JSON.stringify({
            number: 43,
            title: "draft pr",
            state: "closed",
            draft: true,
            merged: false,
            html_url: "https://github.com/f4ah6o/demo/pull/43",
            head: { ref: "gemini/draft", sha: "def456", repo: { full_name: "f4ah6o/demo" } },
            base: { ref: "main" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        method === "DELETE" &&
        url.pathname === "/repos/f4ah6o/demo/git/refs/heads/gemini/draft"
      ) {
        return new Response(null, { status: 204 });
      }
      if (
        method === "DELETE" &&
        url.pathname === "/repos/f4ah6o/demo/git/refs/heads/gemini/stale-branch"
      ) {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/actions/jobs/9001/logs") {
        return new Response("step1 ok\nstep2 failed: assertion error", { status: 200 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/actions/artifacts/5001") {
        return new Response(
          JSON.stringify({
            id: 5001,
            name: "test-summary",
            size_in_bytes: 128,
            expired: false,
            created_at: "2026-12-12T00:00:00Z",
            expires_at: "2027-03-12T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/actions/artifacts/5001/zip") {
        return new Response(createSingleFileStoredZip("summary.txt", "all tests passed"), {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    };

    const app = createApp({ fetchImpl: mockGitHubFetch });
    const base = "https://github-mcp.example.workers.dev";

    // 0. Healthcheck returns setup diagnostics without leaking secrets
    const healthRes = await app.fetch(new Request(`${base}/healthz`), env);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      version: "0.2.0",
      owner_code_configured: true,
      github_auth_mode: "pat",
    });

    // 1. Unauthenticated HEAD /mcp returns 401 + WWW-Authenticate
    const head401 = await app.fetch(new Request(`${base}/mcp`, { method: "HEAD" }), env);
    expect(head401.status).toBe(401);
    expect(head401.headers.get("www-authenticate")).toContain(
      `${base}/.well-known/oauth-protected-resource`,
    );

    // 2. Discovery
    const prRes = await app.fetch(new Request(`${base}/.well-known/oauth-protected-resource`), env);
    expect(prRes.status).toBe(200);
    const prMeta = (await prRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prMeta.resource).toBe(`${base}/mcp`);
    expect(prMeta.authorization_servers).toEqual([base]);

    // 3. Dynamic Client Registration
    const regRes = await app.fetch(
      new Request(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Google Gemini",
          redirect_uris: ["https://gemini.google.com/oauth/callback"],
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };

    // 4. Authorize GET
    const verifier = "verifier-string-with-high-entropy-0123456789abcdef";
    const challenge = await pkceChallenge(verifier);
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "https://gemini.google.com/oauth/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "opaque-state-123");

    const authPageRes = await app.fetch(new Request(authUrl.toString()), env);
    expect(authPageRes.status).toBe(200);
    const html = await authPageRes.text();
    const pendingId = /name="pending_id" value="([^"]+)"/.exec(html)?.[1];
    const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1];
    expect(pendingId).toBeTruthy();
    expect(csrfToken).toBeTruthy();

    // 5a. Wrong owner_code -> 403 retryable form
    const badAuthRes = await app.fetch(
      new Request(`${base}/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          pending_id: pendingId ?? "",
          csrf_token: csrfToken ?? "",
          owner_code: "wrong-code",
        }),
      }),
      env,
    );
    expect(badAuthRes.status).toBe(403);

    // 5b. Correct owner_code -> 302 redirect with code & state
    const okAuthRes = await app.fetch(
      new Request(`${base}/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          pending_id: pendingId ?? "",
          csrf_token: csrfToken ?? "",
          owner_code: env.OWNER_CODE,
        }),
      }),
      env,
    );
    expect(okAuthRes.status).toBe(302);
    const location = new URL(okAuthRes.headers.get("location") ?? "");
    expect(location.searchParams.get("state")).toBe("opaque-state-123");
    const authCode = location.searchParams.get("code") ?? "";
    expect(authCode).toBeTruthy();

    // 6. Token exchange with PKCE
    const tokenRes = await app.fetch(
      new Request(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          client_id: client.client_id,
          redirect_uri: "https://gemini.google.com/oauth/callback",
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    expect(tokens.expires_in).toBe(2592000);

    // 7. Non-rotating refresh token returns the same refresh_token
    const refreshRes = await app.fetch(
      new Request(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
        }),
      }),
      env,
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(refreshed.refresh_token).toBe(tokens.refresh_token);
    expect(refreshed.access_token).not.toBe(tokens.access_token);

    // 8. Authenticated HEAD /mcp returns 200
    const head200 = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "HEAD",
        headers: { authorization: `Bearer ${refreshed.access_token}` },
      }),
      env,
    );
    expect(head200.status).toBe(200);

    // 9. Call MCP tools/call (github_list_pull_requests)
    const mcpRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "github_list_pull_requests",
            arguments: { repo: "f4ah6o/demo" },
          },
        }),
      }),
      env,
    );
    expect(mcpRes.status).toBe(200);
    const rpc = parseSseOrJson(await mcpRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(rpc.result.isError).toBeUndefined();
    const parsedContent = JSON.parse(rpc.result.content[0]?.text ?? "{}");
    expect(parsedContent.count).toBe(1);
    expect(parsedContent.pull_requests[0].number).toBe(42);

    // 10. Guard blocks direct commit to main via MCP
    const blockedRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "github_commit_files",
            arguments: {
              repo: "f4ah6o/demo",
              branch: "main",
              message: "should be blocked",
              changes: [{ action: "upsert", path: "README.md", content: "nope" }],
            },
          },
        }),
      }),
      env,
    );
    expect(blockedRes.status).toBe(200);
    const blockedRpc = parseSseOrJson(await blockedRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(blockedRpc.result.isError).toBe(true);
    expect(blockedRpc.result.content[0]?.text).toContain("protected branch");

    // 11. Merge open same-repo PR with squash & delete_branch
    const mergeRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "github_merge_pull_request",
            arguments: {
              repo: "f4ah6o/demo",
              pull_number: 42,
              merge_method: "squash",
              delete_branch: true,
            },
          },
        }),
      }),
      env,
    );
    expect(mergeRes.status).toBe(200);
    const mergeRpc = parseSseOrJson(await mergeRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mergeRpc.result.isError).toBeUndefined();
    const mergedPayload = JSON.parse(mergeRpc.result.content[0]?.text ?? "{}");
    expect(mergedPayload.merged).toBe(true);
    expect(mergedPayload.branch_deleted).toBe(true);

    // 12. Guard blocks merging draft and external fork PRs
    for (const [id, pullNumber, expectedMsg] of [
      [4, 43, "draft"],
      [5, 44, "external forks"],
    ] as const) {
      const res = await app.fetch(
        new Request(`${base}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${refreshed.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: {
              name: "github_merge_pull_request",
              arguments: { repo: "f4ah6o/demo", pull_number: pullNumber },
            },
          }),
        }),
        env,
      );
      const body = parseSseOrJson(await res.text()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0]?.text).toContain(expectedMsg);
    }

    // 13. Create repository under allowed user and block disallowed org
    const createRepoRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "github_create_repository",
            arguments: { name: "new-project", description: "Created via MCP" },
          },
        }),
      }),
      env,
    );
    const createRepoRpc = parseSseOrJson(await createRepoRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(createRepoRpc.result.isError).toBeUndefined();
    const createdRepo = JSON.parse(createRepoRpc.result.content[0]?.text ?? "{}");
    expect(createdRepo.full_name).toBe("f4ah6o/new-project");

    const blockedOrgRepoRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "github_create_repository",
            arguments: { name: "nope", org: "forbidden-org" },
          },
        }),
      }),
      env,
    );
    const blockedOrgRpc = parseSseOrJson(await blockedOrgRepoRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(blockedOrgRpc.result.isError).toBe(true);
    expect(blockedOrgRpc.result.content[0]?.text).toContain("ALLOWED_REPOS");

    // 14. Close an open PR with comment & delete_branch, and block closing non-open PR
    const closePrRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "github_close_pull_request",
            arguments: {
              repo: "f4ah6o/demo",
              pull_number: 43,
              comment: "Closing superseded draft.",
              delete_branch: true,
            },
          },
        }),
      }),
      env,
    );
    const closePrRpc = parseSseOrJson(await closePrRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(closePrRpc.result.isError).toBeUndefined();
    const closedPrPayload = JSON.parse(closePrRpc.result.content[0]?.text ?? "{}");
    expect(closedPrPayload.state).toBe("closed");
    expect(closedPrPayload.branch_deleted).toBe(true);
    expect(closedPrPayload.comment_url).toContain("issuecomment-701");

    const closeAlreadyClosedRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "github_close_pull_request",
            arguments: { repo: "f4ah6o/demo", pull_number: 45 },
          },
        }),
      }),
      env,
    );
    const closeAlreadyClosedRpc = parseSseOrJson(await closeAlreadyClosedRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(closeAlreadyClosedRpc.result.isError).toBe(true);
    expect(closeAlreadyClosedRpc.result.content[0]?.text).toContain("not open");

    // 15. Fetch Actions job logs and inspect/extract an artifact ZIP entry
    const jobLogsRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "github_get_job_logs",
            arguments: { repo: "f4ah6o/demo", job_id: 9001, tail_lines: 10 },
          },
        }),
      }),
      env,
    );
    const jobLogsRpc = parseSseOrJson(await jobLogsRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(jobLogsRpc.result.isError).toBeUndefined();
    const jobLogsPayload = JSON.parse(jobLogsRpc.result.content[0]?.text ?? "{}");
    expect(jobLogsPayload.logs).toContain("assertion error");

    const artifactRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "github_get_artifact",
            arguments: { repo: "f4ah6o/demo", artifact_id: 5001, file_path: "summary.txt" },
          },
        }),
      }),
      env,
    );
    const artifactRpc = parseSseOrJson(await artifactRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(artifactRpc.result.isError).toBeUndefined();
    const artifactPayload = JSON.parse(artifactRpc.result.content[0]?.text ?? "{}");
    expect(artifactPayload.content).toBe("all tests passed");

    // 16. Delete a working branch standalone and enforce branch/repo guards
    const deleteBranchRes = await app.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "github_delete_branch",
            arguments: { repo: "f4ah6o/demo", branch: "gemini/stale-branch" },
          },
        }),
      }),
      env,
    );
    expect(deleteBranchRes.status).toBe(200);
    const deleteBranchRpc = parseSseOrJson(await deleteBranchRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(deleteBranchRpc.result.isError).toBeUndefined();
    const deleteBranchPayload = JSON.parse(deleteBranchRpc.result.content[0]?.text ?? "{}");
    expect(deleteBranchPayload).toEqual({
      repo: "f4ah6o/demo",
      branch: "gemini/stale-branch",
      deleted: true,
    });

    for (const [id, targetRepo, targetBranch, expectedMsg] of [
      [13, "f4ah6o/demo", "main", "protected branch"],
      [14, "f4ah6o/demo", "feature/other", 'must start with "gemini/"'],
      [15, "other/demo", "gemini/stale-branch", "ALLOWED_REPOS"],
    ] as const) {
      const blockedDeleteRes = await app.fetch(
        new Request(`${base}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${refreshed.access_token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: {
              name: "github_delete_branch",
              arguments: { repo: targetRepo, branch: targetBranch },
            },
          }),
        }),
        env,
      );
      expect(blockedDeleteRes.status).toBe(200);
      const blockedDeleteRpc = parseSseOrJson(await blockedDeleteRes.text()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(blockedDeleteRpc.result.isError).toBe(true);
      expect(blockedDeleteRpc.result.content[0]?.text).toContain(expectedMsg);
    }
  });

  it("enforces OAuth hardening: https redirect_uris, attempt lockout, and required token params", async () => {
    const kv = createMemoryKv();
    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_TOKEN: "ghp_mock",
      OWNER_CODE: "correct-code",
      ALLOWED_REPOS: "f4ah6o/*",
    };
    const app = createApp();
    const base = "https://github-mcp.example.workers.dev";

    // Reject non-localhost plain http redirect URI
    const badReg = await app.fetch(
      new Request(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Insecure Client",
          redirect_uris: ["http://evil.example.com/callback"],
        }),
      }),
      env,
    );
    expect(badReg.status).toBe(400);

    // Allow localhost http redirect URI
    const okReg = await app.fetch(
      new Request(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Local Dev",
          redirect_uris: ["http://localhost:8787/callback"],
        }),
      }),
      env,
    );
    expect(okReg.status).toBe(201);
    const client = (await okReg.json()) as { client_id: string };

    // Lock out pending auth session after 5 wrong Owner Code attempts
    const verifier = "verifier-for-hardening-test-0123456789";
    const challenge = await pkceChallenge(verifier);
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "http://localhost:8787/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const page = await (await app.fetch(new Request(authUrl.toString()), env)).text();
    const pendingId = /name="pending_id" value="([^"]+)"/.exec(page)?.[1] ?? "";
    const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(page)?.[1] ?? "";

    for (let i = 0; i < 4; i++) {
      const res = await app.fetch(
        new Request(`${base}/oauth/authorize`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            pending_id: pendingId,
            csrf_token: csrfToken,
            owner_code: "wrong",
          }),
        }),
        env,
      );
      expect(res.status).toBe(403);
    }

    const fifthRes = await app.fetch(
      new Request(`${base}/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          pending_id: pendingId,
          csrf_token: csrfToken,
          owner_code: "wrong",
        }),
      }),
      env,
    );
    expect(fifthRes.status).toBe(429);

    // Require client_id and redirect_uri on authorization_code token exchange
    const page2 = await (await app.fetch(new Request(authUrl.toString()), env)).text();
    const pendingId2 = /name="pending_id" value="([^"]+)"/.exec(page2)?.[1] ?? "";
    const csrfToken2 = /name="csrf_token" value="([^"]+)"/.exec(page2)?.[1] ?? "";
    const okAuth = await app.fetch(
      new Request(`${base}/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          pending_id: pendingId2,
          csrf_token: csrfToken2,
          owner_code: env.OWNER_CODE,
        }),
      }),
      env,
    );
    const code = new URL(okAuth.headers.get("location") ?? "").searchParams.get("code") ?? "";

    const missingParamsRes = await app.fetch(
      new Request(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(missingParamsRes.status).toBe(400);
  });
});
