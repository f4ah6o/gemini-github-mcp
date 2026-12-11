import { describe, expect, it } from "vitest";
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

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  let binary = "";
  for (const b of digest) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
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

    const mockGitHubFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/repos/f4ah6o/demo/pulls") {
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
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    };

    const app = createApp({ fetchImpl: mockGitHubFetch });
    const base = "https://github-mcp.example.workers.dev";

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
  });
});
