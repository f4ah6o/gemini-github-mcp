import { describe, expect, it } from "vitest";
import type { Env } from "../src/types.js";
import { baseTestEnv, callMcpTool, jsonResponse } from "./test-helpers.js";

describe("Public repository read-only access outside ALLOWED_REPOS", () => {
  it("reads external public repos unauthenticated when GITHUB_PUBLIC_READ_TOKEN is unset", async () => {
    const seenAuthHeaders: Array<{ path: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({ path: url.pathname, auth: headers.get("authorization") });

      if (url.pathname === "/repos/google-research/papervizagent") {
        return jsonResponse({
          full_name: "google-research/papervizagent",
          name: "papervizagent",
          owner: { login: "google-research" },
          private: false,
          description: "PaperVizAgent",
          default_branch: "main",
          stargazers_count: 100,
          html_url: "https://github.com/google-research/papervizagent",
        });
      }
      if (url.pathname === "/repos/google-research/papervizagent/contents/README.md") {
        return jsonResponse({
          type: "file",
          path: "README.md",
          sha: "abc123",
          size: 5,
          encoding: "base64",
          content: btoa("hello"),
          html_url: "https://github.com/google-research/papervizagent/blob/main/README.md",
        });
      }
      if (url.pathname === "/orgs/google-research/repos") {
        return jsonResponse([
          {
            full_name: "google-research/papervizagent",
            name: "papervizagent",
            owner: { login: "google-research" },
            private: false,
            description: "Public repo",
            default_branch: "main",
            html_url: "https://github.com/google-research/papervizagent",
          },
          {
            full_name: "google-research/internal",
            name: "internal",
            owner: { login: "google-research" },
            private: true,
            description: "Should be filtered out",
            default_branch: "main",
            html_url: "https://github.com/google-research/internal",
          },
        ]);
      }
      if (url.pathname === "/repos/f4ah6o/demo") {
        return jsonResponse({
          full_name: "f4ah6o/demo",
          name: "demo",
          owner: { login: "f4ah6o" },
          private: true,
          description: "Private allowed repo",
          default_branch: "main",
          html_url: "https://github.com/f4ah6o/demo",
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const repoRes = await callMcpTool(mockFetch, "github_get_repository", {
      repo: "google-research/papervizagent",
    });
    expect(repoRes.isError).toBeUndefined();
    expect(repoRes.data).toMatchObject({ full_name: "google-research/papervizagent" });

    const fileRes = await callMcpTool(mockFetch, "github_get_file", {
      repo: "google-research/papervizagent",
      path: "README.md",
    });
    expect(fileRes.isError).toBeUndefined();
    expect(fileRes.data).toMatchObject({ path: "README.md", content: "hello" });

    const orgReposRes = await callMcpTool(mockFetch, "github_list_repositories", {
      owner: "google-research",
      is_org: true,
    });
    expect(orgReposRes.isError).toBeUndefined();
    expect(orgReposRes.data).toMatchObject({
      count: 1,
      repositories: [{ full_name: "google-research/papervizagent" }],
    });

    const allowedRes = await callMcpTool(mockFetch, "github_get_repository", {
      repo: "f4ah6o/demo",
    });
    expect(allowedRes.isError).toBeUndefined();

    expect(seenAuthHeaders).toEqual([
      { path: "/repos/google-research/papervizagent", auth: null },
      { path: "/repos/google-research/papervizagent/contents/README.md", auth: null },
      { path: "/orgs/google-research/repos", auth: null },
      { path: "/repos/f4ah6o/demo", auth: "Bearer ghp_test" },
    ]);
  });

  it("uses GITHUB_PUBLIC_READ_TOKEN for external reads instead of primary GITHUB_TOKEN", async () => {
    const seenAuthHeaders: Array<{ path: string; auth: string | null }> = [];
    const envWithPublicToken: Env = {
      ...baseTestEnv,
      GITHUB_PUBLIC_READ_TOKEN: "github_pat_public_zero_scope",
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({ path: url.pathname, auth: headers.get("authorization") });

      if (url.pathname === "/search/code") {
        return jsonResponse({
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              name: "main.py",
              path: "main.py",
              sha: "sha1",
              html_url: "https://github.com/google-research/papervizagent/blob/main/main.py",
            },
          ],
        });
      }
      if (url.pathname === "/repos/f4ah6o/demo/issues") {
        return jsonResponse([]);
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const searchRes = await callMcpTool(
      mockFetch,
      "github_search_code",
      { repo: "google-research/papervizagent", query: "Planner" },
      envWithPublicToken,
    );
    expect(searchRes.isError).toBeUndefined();
    expect(searchRes.data).toMatchObject({ total_count: 1 });

    const allowedRes = await callMcpTool(
      mockFetch,
      "github_list_issues",
      { repo: "f4ah6o/demo" },
      envWithPublicToken,
    );
    expect(allowedRes.isError).toBeUndefined();

    expect(seenAuthHeaders).toEqual([
      { path: "/search/code", auth: "Bearer github_pat_public_zero_scope" },
      { path: "/repos/f4ah6o/demo/issues", auth: "Bearer ghp_test" },
    ]);
  });

  it("keeps write tools and sensitive read tools restricted to ALLOWED_REPOS", async () => {
    const failFetch: typeof fetch = async () => {
      throw new Error("Should not call GitHub API for restricted tools outside ALLOWED_REPOS");
    };

    const blockedCalls: Array<[string, Record<string, unknown>]> = [
      ["github_create_branch", { repo: "google-research/papervizagent", new_branch: "gemini/x" }],
      ["github_create_issue", { repo: "google-research/papervizagent", title: "hi" }],
      ["github_list_actions_secrets", { repo: "google-research/papervizagent" }],
      ["github_list_actions_variables", { repo: "google-research/papervizagent" }],
      ["github_list_webhooks", { repo: "google-research/papervizagent" }],
      ["github_list_dependabot_alerts", { repo: "google-research/papervizagent" }],
      ["github_get_job_logs", { repo: "google-research/papervizagent", job_id: 1 }],
      ["github_get_artifact", { repo: "google-research/papervizagent", artifact_id: 1 }],
      ["github_list_collaborators", { repo: "google-research/papervizagent" }],
    ];

    for (const [tool, args] of blockedCalls) {
      const res = await callMcpTool(failFetch, tool, args);
      expect(res.isError, `${tool} should be blocked`).toBe(true);
      expect(res.text).toContain("ALLOWED_REPOS");
    }
  });

  it("blocks external reads when ALLOW_PUBLIC_READ is false", async () => {
    const strictEnv: Env = {
      ...baseTestEnv,
      ALLOW_PUBLIC_READ: "false",
    };
    const failFetch: typeof fetch = async () => {
      throw new Error("Should not call GitHub API when ALLOW_PUBLIC_READ=false");
    };

    const res = await callMcpTool(
      failFetch,
      "github_get_repository",
      { repo: "google-research/papervizagent" },
      strictEnv,
    );
    expect(res.isError).toBe(true);
    expect(res.text).toContain("ALLOWED_REPOS");
  });
});
