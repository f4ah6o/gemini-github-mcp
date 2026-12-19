import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { describe, expect, it } from "vitest";
import { createGitHubMcpServer } from "../src/mcp.js";
import type { Env } from "../src/types.js";

function jsonResponse(data: unknown, status = 200): Response {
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

async function callTool(
  env: Env,
  fetchImpl: typeof fetch,
  name: string,
  args: Record<string, unknown>,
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

const baseEnv: Env = {
  OAUTH_KV: {} as KVNamespace,
  GITHUB_TOKEN: "ghp_test",
  OWNER_CODE: "secret",
  ALLOWED_REPOS: "f4ah6o/*",
  ALLOWED_BRANCH_PREFIX: "gemini/",
  PROTECTED_BRANCHES: "main,master",
};

describe("Phase 1 tools: repositories, branches, commits, tags, releases", () => {
  it("lists, inspects, and updates repositories while enforcing ALLOWED_REPOS", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/installation/repositories") {
        return jsonResponse({
          repositories: [
            {
              full_name: "f4ah6o/demo",
              name: "demo",
              owner: { login: "f4ah6o" },
              private: false,
              description: "Allowed repo",
              default_branch: "main",
              html_url: "https://github.com/f4ah6o/demo",
            },
            {
              full_name: "other/secret",
              name: "secret",
              owner: { login: "other" },
              private: true,
              description: "Should be filtered out",
              default_branch: "main",
              html_url: "https://github.com/other/secret",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo") {
        return jsonResponse({
          full_name: "f4ah6o/demo",
          name: "demo",
          owner: { login: "f4ah6o" },
          private: false,
          description: "Allowed repo",
          default_branch: "main",
          topics: ["mcp"],
          stargazers_count: 10,
          html_url: "https://github.com/f4ah6o/demo",
          clone_url: "https://github.com/f4ah6o/demo.git",
        });
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo") {
        return jsonResponse({
          full_name: "f4ah6o/demo",
          name: "demo",
          owner: { login: "f4ah6o" },
          private: false,
          description: "Updated desc",
          default_branch: "main",
          html_url: "https://github.com/f4ah6o/demo",
        });
      }
      if (method === "PUT" && url.pathname === "/repos/f4ah6o/demo/topics") {
        return jsonResponse({ names: ["mcp", "github-app"] });
      }
      throw new Error(`Unexpected: ${method} ${url.pathname}`);
    };

    const listed = await callTool(baseEnv, mockFetch, "github_list_repositories", {});
    expect(listed.isError).toBeUndefined();
    expect(listed.data).toMatchObject({
      count: 1,
      repositories: [{ full_name: "f4ah6o/demo" }],
    });

    const detail = await callTool(baseEnv, mockFetch, "github_get_repository", {
      repo: "f4ah6o/demo",
    });
    expect(detail.isError).toBeUndefined();
    expect(detail.data).toMatchObject({ full_name: "f4ah6o/demo", stargazers_count: 10 });

    const updated = await callTool(baseEnv, mockFetch, "github_update_repository", {
      repo: "f4ah6o/demo",
      description: "Updated desc",
      topics: ["mcp", "github-app"],
    });
    expect(updated.isError).toBeUndefined();
    expect(updated.data).toMatchObject({
      description: "Updated desc",
      topics: ["mcp", "github-app"],
    });
  });

  it("supports branches, commits, compare, tags, and releases CRUD", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/branches") {
        return jsonResponse([{ name: "main", protected: true, commit: { sha: "aaa111" } }]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/commits") {
        return jsonResponse([
          {
            sha: "aaa111",
            html_url: "https://github.com/f4ah6o/demo/commit/aaa111",
            commit: {
              message: "feat: init",
              author: { name: "f4ah6o", date: "2026-12-19T00:00:00Z" },
            },
            author: { login: "f4ah6o" },
          },
        ]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/commits/aaa111") {
        return jsonResponse({
          sha: "aaa111",
          html_url: "https://github.com/f4ah6o/demo/commit/aaa111",
          commit: { message: "feat: init", author: { date: "2026-12-19T00:00:00Z" } },
          author: { login: "f4ah6o" },
          parents: [],
          stats: { additions: 5, deletions: 0, total: 5 },
          files: [
            { filename: "README.md", status: "added", additions: 5, deletions: 0, changes: 5 },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/compare/main...gemini/test") {
        return jsonResponse({
          status: "ahead",
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          html_url: "https://github.com/f4ah6o/demo/compare/main...gemini/test",
          commits: [
            { sha: "bbb222", commit: { message: "feat: test" }, author: { login: "f4ah6o" } },
          ],
          files: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/tags") {
        return jsonResponse([{ name: "v0.1.0", commit: { sha: "aaa111" } }]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/ref/heads/main") {
        return jsonResponse({ ref: "refs/heads/main", object: { sha: "aaa111", type: "commit" } });
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/tags") {
        return jsonResponse({ sha: "tagobj111" }, 201);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/refs") {
        return jsonResponse({ ref: "refs/tags/v0.2.0", object: { sha: "tagobj111" } }, 201);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/releases") {
        return jsonResponse([
          {
            id: 101,
            tag_name: "v0.1.0",
            target_commitish: "main",
            name: "v0.1.0",
            draft: false,
            prerelease: false,
            html_url: "https://github.com/f4ah6o/demo/releases/tag/v0.1.0",
            created_at: "2026-12-10T00:00:00Z",
            published_at: "2026-12-10T00:00:00Z",
          },
        ]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/releases") {
        return jsonResponse(
          {
            id: 102,
            tag_name: "v0.2.0",
            target_commitish: "main",
            name: "Release v0.2.0",
            body: "Changelog",
            draft: false,
            prerelease: false,
            html_url: "https://github.com/f4ah6o/demo/releases/tag/v0.2.0",
            created_at: "2026-12-19T00:00:00Z",
            published_at: "2026-12-19T00:00:00Z",
          },
          201,
        );
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/releases/102") {
        return jsonResponse({
          id: 102,
          tag_name: "v0.2.0",
          target_commitish: "main",
          name: "Release v0.2.0 (edited)",
          draft: false,
          prerelease: true,
          html_url: "https://github.com/f4ah6o/demo/releases/tag/v0.2.0",
          created_at: "2026-12-19T00:00:00Z",
          published_at: "2026-12-19T00:00:00Z",
        });
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/releases/102") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected: ${method} ${url.pathname}`);
    };

    const branches = await callTool(baseEnv, mockFetch, "github_list_branches", {
      repo: "f4ah6o/demo",
    });
    expect(branches.data).toMatchObject({
      count: 1,
      branches: [{ name: "main", protected: true }],
    });

    const commits = await callTool(baseEnv, mockFetch, "github_list_commits", {
      repo: "f4ah6o/demo",
    });
    expect(commits.data).toMatchObject({ count: 1, commits: [{ sha: "aaa111" }] });

    const commit = await callTool(baseEnv, mockFetch, "github_get_commit", {
      repo: "f4ah6o/demo",
      ref: "aaa111",
    });
    expect(commit.data).toMatchObject({ sha: "aaa111", stats: { total: 5 } });

    const cmp = await callTool(baseEnv, mockFetch, "github_compare_commits", {
      repo: "f4ah6o/demo",
      base: "main",
      head: "gemini/test",
    });
    expect(cmp.data).toMatchObject({ status: "ahead", ahead_by: 1 });

    const tags = await callTool(baseEnv, mockFetch, "github_list_tags", { repo: "f4ah6o/demo" });
    expect(tags.data).toMatchObject({ count: 1, tags: [{ name: "v0.1.0" }] });

    const createdTag = await callTool(baseEnv, mockFetch, "github_create_tag", {
      repo: "f4ah6o/demo",
      tag: "v0.2.0",
      target: "main",
      message: "Release v0.2.0",
    });
    expect(createdTag.data).toMatchObject({ tag: "v0.2.0", annotated: true, sha: "tagobj111" });

    const rels = await callTool(baseEnv, mockFetch, "github_list_releases", {
      repo: "f4ah6o/demo",
    });
    expect(rels.data).toMatchObject({ count: 1 });

    const createdRel = await callTool(baseEnv, mockFetch, "github_create_release", {
      repo: "f4ah6o/demo",
      tag_name: "v0.2.0",
      name: "Release v0.2.0",
      body: "Changelog",
    });
    expect(createdRel.data).toMatchObject({ id: 102, tag_name: "v0.2.0" });

    const updatedRel = await callTool(baseEnv, mockFetch, "github_update_release", {
      repo: "f4ah6o/demo",
      release_id: 102,
      name: "Release v0.2.0 (edited)",
      prerelease: true,
    });
    expect(updatedRel.data).toMatchObject({ prerelease: true });

    const deletedRel = await callTool(baseEnv, mockFetch, "github_delete_release", {
      repo: "f4ah6o/demo",
      release_id: 102,
    });
    expect(deletedRel.data).toEqual({ repo: "f4ah6o/demo", release_id: 102, deleted: true });
  });
});
