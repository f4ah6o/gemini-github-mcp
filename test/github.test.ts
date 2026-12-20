import { describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../src/github.js";
import { GuardError } from "../src/guard.js";
import { PatchError } from "../src/patch.js";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHubClient", () => {
  it("invokes global fetch without binding this to the GitHubClient instance", async () => {
    const originalFetch = globalThis.fetch;
    let observedThis: unknown = "unset";
    const strictFetch = function (this: unknown) {
      // biome-ignore lint/complexity/noUselessThisAlias: intentionally verify `this` binding
      observedThis = this;
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(jsonResponse({ default_branch: "main" }));
    } as unknown as typeof fetch;

    vi.stubGlobal("fetch", strictFetch);
    try {
      const client = new GitHubClient("ghp_dummy");
      const branch = await client.getDefaultBranch("f4ah6o", "demo");
      expect(branch).toBe("main");
      expect(observedThis).not.toBe(client);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("supports getAuthenticatedUser and createRepository for user and org endpoints", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (method === "GET" && url.pathname === "/user") {
        return jsonResponse({ login: "f4ah6o" });
      }
      if (method === "POST" && url.pathname === "/user/repos") {
        return jsonResponse(
          {
            full_name: "f4ah6o/new-app",
            name: "new-app",
            owner: { login: "f4ah6o" },
            private: true,
            description: "Test repo",
            default_branch: "main",
            html_url: "https://github.com/f4ah6o/new-app",
            clone_url: "https://github.com/f4ah6o/new-app.git",
          },
          201,
        );
      }
      if (method === "POST" && url.pathname === "/orgs/my-org/repos") {
        return jsonResponse(
          {
            full_name: "my-org/shared-lib",
            name: "shared-lib",
            owner: { login: "my-org" },
            private: false,
            description: null,
            default_branch: "main",
            html_url: "https://github.com/my-org/shared-lib",
            clone_url: "https://github.com/my-org/shared-lib.git",
          },
          201,
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);
    expect(await client.getAuthenticatedUser()).toEqual({ login: "f4ah6o" });

    const userRepo = await client.createRepository({
      name: "new-app",
      description: "Test repo",
    });
    expect(userRepo.full_name).toBe("f4ah6o/new-app");
    expect(userRepo.private).toBe(true);
    expect(calls.find((c) => c.path === "/user/repos")?.body).toEqual({
      name: "new-app",
      private: true,
      auto_init: true,
      description: "Test repo",
    });

    const orgRepo = await client.createRepository({
      name: "shared-lib",
      org: "my-org",
      private: false,
      licenseTemplate: "mit",
    });
    expect(orgRepo.full_name).toBe("my-org/shared-lib");
    expect(calls.find((c) => c.path === "/orgs/my-org/repos")?.body).toEqual({
      name: "shared-lib",
      private: false,
      auto_init: true,
      license_template: "mit",
    });
  });

  it("executes Git Data API atomic commit sequence with force: false and optional executable mode", async () => {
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
        const content = (body as { content?: string })?.content;
        return jsonResponse({ sha: content?.startsWith("#!") ? "blob-sha-2" : "blob-sha-1" }, 201);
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
      { action: "upsert", path: "scripts/run.sh", content: "#!/bin/sh\n", mode: "100755" },
      { action: "delete", path: "OLD.md" },
    ]);

    expect(result).toEqual({
      branch: "gemini/task-1",
      commit_sha: "new-commit-sha",
      parent_sha: "parent-sha",
      files_changed: 3,
      commit_url: "https://github.com/f4ah6o/demo/commit/new-commit-sha",
    });

    const treeCall = calls.find((c) => c.path.endsWith("/git/trees"));
    expect(treeCall?.body).toEqual({
      base_tree: "base-tree-sha",
      tree: [
        { path: "README.md", mode: "100644", type: "blob", sha: "blob-sha-1" },
        { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "blob-sha-2" },
        { path: "OLD.md", mode: "100644", type: "blob", sha: null },
      ],
    });

    const patchCall = calls.find((c) => c.method === "PATCH");
    expect(patchCall?.body).toEqual({
      sha: "new-commit-sha",
      force: false,
    });
  });

  it("commits incremental patch changes (edits and unified_diff) anchored to parentCommitSha", async () => {
    const createdBlobs: string[] = [];
    const expectedSha = "1".repeat(40);
    const secondSha = "2".repeat(40);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/ref/heads/gemini/patch-1") {
        return jsonResponse({
          ref: "refs/heads/gemini/patch-1",
          object: { sha: "parent-sha-p", type: "commit" },
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/commits/parent-sha-p") {
        return jsonResponse({ sha: "parent-sha-p", tree: { sha: "base-tree-p" } });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/contents/src/app.ts") {
        expect(url.searchParams.get("ref")).toBe("parent-sha-p");
        return jsonResponse({
          type: "file",
          path: "src/app.ts",
          sha: expectedSha,
          size: 27,
          encoding: "base64",
          content: btoa("const version = '0.1.0';\n"),
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/contents/README.md") {
        expect(url.searchParams.get("ref")).toBe("parent-sha-p");
        return jsonResponse({
          type: "file",
          path: "README.md",
          sha: secondSha,
          size: 16,
          encoding: "base64",
          content: btoa("# Demo\n\nOld line\n"),
        });
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/blobs") {
        const content = (body as { content: string }).content;
        createdBlobs.push(content);
        return jsonResponse({ sha: `blob-${createdBlobs.length}` }, 201);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/trees") {
        return jsonResponse({ sha: "new-tree-p" }, 201);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/commits") {
        return jsonResponse({ sha: "new-commit-p", tree: { sha: "new-tree-p" } }, 201);
      }
      if (
        method === "PATCH" &&
        url.pathname === "/repos/f4ah6o/demo/git/refs/heads/gemini/patch-1"
      ) {
        return jsonResponse({
          ref: "refs/heads/gemini/patch-1",
          object: { sha: "new-commit-p", type: "commit" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);
    const result = await client.commitFiles(
      "f4ah6o",
      "demo",
      "gemini/patch-1",
      "feat: apply patches",
      [
        {
          action: "patch",
          path: "src/app.ts",
          edits: [{ old_text: "0.1.0", new_text: "0.2.0" }],
          expected_sha: expectedSha,
        },
        {
          action: "patch",
          path: "README.md",
          unified_diff: "@@ -1,3 +1,3 @@\n # Demo\n \n-Old line\n+New line\n",
        },
      ],
      { maxFileBytes: 1024 },
    );

    expect(createdBlobs).toContain("const version = '0.2.0';\n");
    expect(createdBlobs).toContain("# Demo\n\nNew line\n");
    expect(result.files_changed).toBe(2);
    expect(result.patched_files).toEqual([
      {
        path: "src/app.ts",
        previous_sha: expectedSha,
        new_sha: "blob-1",
        strategy: "edits",
        applied_count: 1,
      },
      {
        path: "README.md",
        previous_sha: secondSha,
        new_sha: "blob-2",
        strategy: "unified_diff",
        applied_count: 1,
      },
    ]);
  });

  it("aborts patch commit on expected_sha mismatch or post-patch maxFileBytes overflow", async () => {
    const currentSha = "a".repeat(40);
    const wrongSha = "b".repeat(40);
    let wroteBlob = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/ref/heads/gemini/patch-2") {
        return jsonResponse({
          ref: "refs/heads/gemini/patch-2",
          object: { sha: "parent-sha-2", type: "commit" },
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/git/commits/parent-sha-2") {
        return jsonResponse({ sha: "parent-sha-2", tree: { sha: "base-tree-2" } });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/contents/file.txt") {
        return jsonResponse({
          type: "file",
          path: "file.txt",
          sha: currentSha,
          size: 6,
          encoding: "base64",
          content: btoa("hello\n"),
        });
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/git/blobs") {
        wroteBlob = true;
        return jsonResponse({ sha: "unexpected" }, 201);
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);

    await expect(
      client.commitFiles("f4ah6o", "demo", "gemini/patch-2", "bad sha", [
        {
          action: "patch",
          path: "file.txt",
          edits: [{ old_text: "hello", new_text: "world" }],
          expected_sha: wrongSha,
        },
      ]),
    ).rejects.toThrow(PatchError);

    await expect(
      client.commitFiles(
        "f4ah6o",
        "demo",
        "gemini/patch-2",
        "too big",
        [
          {
            action: "patch",
            path: "file.txt",
            edits: [{ old_text: "hello", new_text: "x".repeat(50) }],
          },
        ],
        { maxFileBytes: 20 },
      ),
    ).rejects.toThrow(GuardError);

    expect(wroteBlob).toBe(false);
  });

  it("supports getPullRequest, mergePullRequest, and deleteBranch (204 No Content)", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/7") {
        return jsonResponse({
          number: 7,
          title: "feat: merge support",
          state: "open",
          draft: false,
          merged: false,
          html_url: "https://github.com/f4ah6o/demo/pull/7",
          head: {
            ref: "gemini/merge",
            sha: "head-sha-7",
            repo: { full_name: "f4ah6o/demo" },
          },
          base: { ref: "main" },
        });
      }
      if (method === "PUT" && url.pathname === "/repos/f4ah6o/demo/pulls/7/merge") {
        return jsonResponse({
          sha: "merged-sha-7",
          merged: true,
          message: "Pull Request successfully merged",
        });
      }
      if (
        method === "DELETE" &&
        url.pathname === "/repos/f4ah6o/demo/git/refs/heads/gemini/merge"
      ) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);
    const pr = await client.getPullRequest("f4ah6o", "demo", 7);
    expect(pr.head).toBe("gemini/merge");
    expect(pr.head_repo).toBe("f4ah6o/demo");

    const merged = await client.mergePullRequest("f4ah6o", "demo", 7, {
      mergeMethod: "squash",
      commitTitle: "feat: merge support (#7)",
      sha: "head-sha-7",
    });
    expect(merged).toEqual({
      pull_number: 7,
      merged: true,
      sha: "merged-sha-7",
      message: "Pull Request successfully merged",
      merge_method: "squash",
    });

    await client.deleteBranch("f4ah6o", "demo", "gemini/merge");
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      merge_method: "squash",
      commit_title: "feat: merge support (#7)",
      sha: "head-sha-7",
    });
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("supports closePullRequest via PATCH /pulls/:number", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/pulls/9") {
        return jsonResponse({
          number: 9,
          title: "wip: obsolete",
          state: "closed",
          draft: false,
          html_url: "https://github.com/f4ah6o/demo/pull/9",
          head: { ref: "gemini/obsolete", sha: "head-sha-9" },
          base: { ref: "main" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);
    const closed = await client.closePullRequest("f4ah6o", "demo", 9);
    expect(closed).toEqual({
      number: 9,
      title: "wip: obsolete",
      state: "closed",
      url: "https://github.com/f4ah6o/demo/pull/9",
      head: "gemini/obsolete",
      base: "main",
    });
    expect(calls[0]?.body).toEqual({ state: "closed" });
  });

  it("rejects oversized files in getFile when GitHub omits base64 content", async () => {
    const mockFetch: typeof fetch = async () =>
      jsonResponse({
        type: "file",
        path: "large.bin",
        sha: "abc",
        size: 2_000_000,
        encoding: "none",
        content: "",
      });

    const client = new GitHubClient("ghp_dummy", mockFetch);
    await expect(client.getFile("f4ah6o", "demo", "large.bin")).rejects.toThrow("1 MB");
  });

  it("supports issues, comments, and pull request file diffs while filtering PRs from listIssues", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/issues") {
        expect(url.searchParams.get("per_page")).toBe("100");
        return jsonResponse([
          {
            number: 1,
            title: "Bug report",
            state: "open",
            html_url: "https://github.com/f4ah6o/demo/issues/1",
            labels: [{ name: "bug" }],
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-02T00:00:00Z",
          },
          {
            number: 2,
            title: "Some PR",
            state: "open",
            html_url: "https://github.com/f4ah6o/demo/pull/2",
            labels: [],
            pull_request: { url: "..." },
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-02T00:00:00Z",
          },
        ]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/issues") {
        return jsonResponse(
          {
            number: 3,
            title: "Follow-up task",
            state: "open",
            html_url: "https://github.com/f4ah6o/demo/issues/3",
            labels: [{ name: "task" }],
            created_at: "2026-12-10T00:00:00Z",
            updated_at: "2026-12-10T00:00:00Z",
          },
          201,
        );
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/issues/3/comments") {
        return jsonResponse(
          {
            id: 501,
            html_url: "https://github.com/f4ah6o/demo/issues/3#issuecomment-501",
            created_at: "2026-12-10T01:00:00Z",
          },
          201,
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/2/files") {
        return jsonResponse([
          {
            filename: "src/index.ts",
            status: "modified",
            additions: 4,
            deletions: 1,
            changes: 5,
            patch: "@@ -1,2 +1,5 @@\n+hello",
          },
        ]);
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);

    const issues = await client.listIssues("f4ah6o", "demo");
    expect(issues).toHaveLength(1);
    expect(issues[0]?.number).toBe(1);

    const created = await client.createIssue("f4ah6o", "demo", {
      title: "Follow-up task",
      labels: ["task"],
    });
    expect(created.number).toBe(3);

    const comment = await client.addComment("f4ah6o", "demo", 3, "Done!");
    expect(comment.id).toBe(501);

    const diff = await client.getPullRequestFiles("f4ah6o", "demo", 2);
    expect(diff[0]?.filename).toBe("src/index.ts");
    expect(diff[0]?.patch).toContain("+hello");
  });

  it("supports Actions workflow runs, jobs, redirected job logs (without leaking auth), and artifacts", async () => {
    const authHeadersSeen: Array<{ host: string; hasAuth: boolean }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const headers = new Headers(init?.headers);
      authHeadersSeen.push({ host: url.host, hasAuth: headers.has("authorization") });

      if (url.pathname === "/repos/f4ah6o/demo/actions/runs") {
        return jsonResponse({
          total_count: 1,
          workflow_runs: [
            {
              id: 1001,
              name: "CI",
              display_title: "feat: test",
              run_number: 12,
              status: "completed",
              conclusion: "failure",
              event: "push",
              head_branch: "main",
              head_sha: "abc1234",
              html_url: "https://github.com/f4ah6o/demo/actions/runs/1001",
              created_at: "2026-12-12T00:00:00Z",
              updated_at: "2026-12-12T00:01:00Z",
            },
          ],
        });
      }
      if (url.pathname === "/repos/f4ah6o/demo/actions/runs/1001/jobs") {
        return jsonResponse({
          total_count: 1,
          jobs: [
            {
              id: 2001,
              name: "test",
              status: "completed",
              conclusion: "failure",
              started_at: "2026-12-12T00:00:05Z",
              completed_at: "2026-12-12T00:00:55Z",
              html_url: "https://github.com/f4ah6o/demo/actions/runs/1001/job/2001",
              steps: [{ name: "pnpm test", number: 3, status: "completed", conclusion: "failure" }],
            },
          ],
        });
      }
      if (url.pathname === "/repos/f4ah6o/demo/actions/jobs/2001/logs") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://pipelines.actions.example/logs/2001.txt" },
        });
      }
      if (url.host === "pipelines.actions.example" && url.pathname === "/logs/2001.txt") {
        return new Response("line1\nline2\nline3\nline4", { status: 200 });
      }
      if (url.pathname === "/repos/f4ah6o/demo/actions/runs/1001/artifacts") {
        return jsonResponse({
          total_count: 1,
          artifacts: [
            {
              id: 3001,
              name: "coverage-report",
              size_in_bytes: 512,
              expired: false,
              created_at: "2026-12-12T00:01:00Z",
              expires_at: "2027-03-12T00:01:00Z",
              workflow_run: { id: 1001 },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url.toString()}`);
    };

    const client = new GitHubClient("ghp_dummy", mockFetch);

    const runs = await client.listWorkflowRuns("f4ah6o", "demo", { branch: "main", limit: 5 });
    expect(runs.workflow_runs[0]?.id).toBe(1001);

    const jobs = await client.listWorkflowRunJobs("f4ah6o", "demo", 1001);
    expect(jobs.jobs[0]?.steps[0]?.conclusion).toBe("failure");

    const logs = await client.getJobLogs("f4ah6o", "demo", 2001, { tailLines: 2 });
    expect(logs.total_lines).toBe(4);
    expect(logs.returned_lines).toBe(2);
    expect(logs.truncated).toBe(true);
    expect(logs.logs).toBe("line3\nline4");
    const logReq = authHeadersSeen.find((h) => h.host === "pipelines.actions.example");
    expect(logReq?.hasAuth).toBe(false);

    const artifacts = await client.listArtifacts("f4ah6o", "demo", { runId: 1001 });
    expect(artifacts.artifacts[0]?.name).toBe("coverage-report");
  });
});
