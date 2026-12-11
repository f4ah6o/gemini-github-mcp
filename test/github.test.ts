import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/github.js";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHubClient.commitFiles", () => {
  it("executes Git Data API atomic commit sequence with force: false", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/ref/heads/gemini/task-1") {
        return jsonResponse({
          ref: "refs/heads/gemini/task-1",
          object: { sha: "parent-sha", type: "commit" },
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/commits/parent-sha") {
        return jsonResponse({ sha: "parent-sha", tree: { sha: "base-tree-sha" } });
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/blobs") {
        return jsonResponse({ sha: "blob-sha-1" }, 201);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/trees") {
        return jsonResponse({ sha: "new-tree-sha" }, 201);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/commits") {
        return jsonResponse({ sha: "new-commit-sha", tree: { sha: "new-tree-sha" } }, 201);
      }
      if (
        method === "PATCH" &&
        url.pathname === "/repos/f4ah6o/demo/git/refs/heads/gemini/task-1"
      ) {
        return jsonResponse({
          ref: "refs/heads/gemini/task-1",
          object: { sha: "new-commit-sha", type: "commit" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);
    const result = await client.commitFiles("f4ah6o", "demo", "gemini/task-1", "docs: update", [
      { action: "upsert", path: "README.md", content: "# Hello\n" },
      { action: "delete", path: "OLD.md" },
    ]);

    expect(result).toEqual({
      branch: "gemini/task-1",
      commit_sha: "new-commit-sha",
      parent_sha: "parent-sha",
      files_changed: 2,
      commit_url: "https://github.com/f4ah6o/demo/commit/new-commit-sha",
    });

    const treeCall = calls.find((c) => c.path.endsWith("/git/trees"));
    expect(treeCall?.body).toEqual({
      base_tree: "base-tree-sha",
      tree: [
        { path: "README.md", mode: "100644", type: "blob", sha: "blob-sha-1" },
        { path: "OLD.md", mode: "100644", type: "blob", sha: null },
      ],
    });

    const patchCall = calls.find((c) => c.method === "PATCH");
    expect(patchCall?.body).toEqual({
      sha: "new-commit-sha",
      force: false,
    });
  });
});
