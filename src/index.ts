import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import {
  handleMcpEventsRpc,
  injectEventsCapabilityIntoInitializeResponse,
  isMcpEventsMethod,
  registerGitHubWebhookRoute,
} from "./events.js";
import { inspectGitHubAuthConfig } from "./github-auth.js";
import { createGitHubMcpServer } from "./mcp.js";
import { buildWwwAuthenticateHeader, registerOAuthRoutes, verifyBearerToken } from "./oauth.js";
import type { Env } from "./types.js";
import { APP_VERSION } from "./version.js";

export interface AppOptions {
  fetchImpl?: typeof fetch;
}

export function createApp(options: AppOptions = {}): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/healthz", (c) => {
    const authStatus = inspectGitHubAuthConfig(c.env);
    return c.json({
      status: "ok",
      version: APP_VERSION,
      owner_code_configured: Boolean(c.env.OWNER_CODE?.trim()),
      github_auth_mode: authStatus.mode,
      ...(authStatus.missingAppVars ? { missing_github_app_vars: authStatus.missingAppVars } : {}),
    });
  });

  registerOAuthRoutes(app);
  registerGitHubWebhookRoute(app, options.fetchImpl);

  app.all("/mcp", async (c) => {
    const token = await verifyBearerToken(c);
    if (!token) {
      if (c.req.method === "HEAD") {
        return c.body(null, 401, {
          "WWW-Authenticate": buildWwwAuthenticateHeader(c),
        });
      }
      return c.json(
        { error: "unauthorized", error_description: "Valid Bearer token required" },
        401,
        {
          "WWW-Authenticate": buildWwwAuthenticateHeader(c),
        },
      );
    }

    if (c.req.method === "HEAD") {
      return c.body(null, 200);
    }

    let requestToHandle = c.req.raw;
    let rpcMethod: string | undefined;

    if (c.req.method === "POST") {
      const rawBody = await c.req.text();
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const record = parsed as {
            id?: string | number | null;
            method?: unknown;
            params?: unknown;
          };
          if (typeof record.method === "string") {
            rpcMethod = record.method;
            if (isMcpEventsMethod(record.method)) {
              const rpcResponse = await handleMcpEventsRpc(
                { id: record.id, method: record.method, params: record.params },
                { env: c.env, clientId: token.client_id },
              );
              return c.json(rpcResponse);
            }
          }
        }
      } catch {
        // Fall through to let the MCP transport return its standard JSON-RPC parse error.
      }

      requestToHandle = new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: c.req.raw.headers,
        body: rawBody,
      });
    }

    const server = createGitHubMcpServer(c.env, options.fetchImpl);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    try {
      const response = await transport.handleRequest(requestToHandle);
      if (rpcMethod === "initialize") {
        return await injectEventsCapabilityIntoInitializeResponse(response);
      }
      return response;
    } finally {
      await transport.close();
      await server.close();
    }
  });

  return app;
}

export default createApp();
