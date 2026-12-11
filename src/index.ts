import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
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

    const server = createGitHubMcpServer(c.env, options.fetchImpl);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await transport.close();
      await server.close();
    }
  });

  return app;
}

export default createApp();
