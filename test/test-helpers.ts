import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createGitHubMcpServer } from "../src/mcp.js";
import type { Env } from "../src/types.js";

export const baseTestEnv: Env = {
  OAUTH_KV: {} as KVNamespace,
  GITHUB_TOKEN: "ghp_test",
  OWNER_CODE: "secret",
  ALLOWED_REPOS: "f4ah6o/*",
  ALLOWED_BRANCH_PREFIX: "gemini/",
  PROTECTED_BRANCHES: "main,master",
};

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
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
  if (!last) throw new Error(`No JSON payload found: ${text}`);
  return JSON.parse(last);
}

export async function callMcpTool(
  fetchImpl: typeof fetch,
  name: string,
  args: Record<string, unknown>,
  env: Env = baseTestEnv,
): Promise<{ isError?: boolean; data: unknown; text: string }> {
  const server = createGitHubMcpServer(env, fetchImpl);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const res = await transport.handleRequest(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const rpc = parseSseOrJson(await res.text()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  const text = rpc.result.content[0]?.text ?? "";
  let data: unknown = text;
  if (!rpc.result.isError) {
    data = JSON.parse(text);
  }
  return { isError: rpc.result.isError, data, text };
}
