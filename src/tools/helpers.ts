import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GitHubClient } from "../github.js";
import { assertReadableRepo } from "../guard.js";
import type { GuardConfig } from "../types.js";

export interface ToolContext {
  server: McpServer;
  github: GitHubClient;
  publicGithub: GitHubClient;
  guardConfig: GuardConfig;
}

export function resolveReadTarget(
  repo: string,
  ctx: Pick<ToolContext, "github" | "publicGithub" | "guardConfig">,
): { owner: string; name: string; allowed: boolean; client: GitHubClient } {
  const { owner, name, allowed } = assertReadableRepo(repo, ctx.guardConfig);
  return {
    owner,
    name,
    allowed,
    client: allowed ? ctx.github : ctx.publicGithub,
  };
}

export function okJson(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function errResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}
