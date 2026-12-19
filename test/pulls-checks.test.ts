import { describe, expect, it } from "vitest";
import { callMcpTool, jsonResponse } from "./test-helpers.js";

describe("Phase 2 tools: pull requests lifecycle, reviews, and checks", () => {
  it("supports PR detail, update, commits, reviews, review comments, reviewers, and update-branch", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/10") {
        return jsonResponse({
          number: 10,
          title: "feat: phase2",
          body: "details",
          state: "open",
          draft: false,
          merged: false,
          mergeable: true,
          mergeable_state: "clean",
          html_url: "https://github.com/f4ah6o/demo/pull/10",
          user: { login: "f4ah6o" },
          labels: [{ name: "enhancement" }],
          assignees: [{ login: "f4ah6o" }],
          requested_reviewers: [{ login: "reviewer1" }],
          commits: 2,
          additions: 20,
          deletions: 3,
          changed_files: 2,
          head: {
            ref: "gemini/phase2",
            sha: "headsha10",
            repo: { full_name: "f4ah6o/demo" },
          },
          base: { ref: "main" },
        });
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/pulls/10") {
        return jsonResponse({
          number: 10,
          title: "feat: phase2 updated",
          state: "open",
          draft: false,
          html_url: "https://github.com/f4ah6o/demo/pull/10",
          head: { ref: "gemini/phase2", sha: "headsha10" },
          base: { ref: "main" },
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/10/commits") {
        return jsonResponse([
          {
            sha: "headsha10",
            html_url: "https://github.com/f4ah6o/demo/commit/headsha10",
            commit: { message: "feat: add reviews" },
            author: { login: "f4ah6o" },
          },
        ]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/10/reviews") {
        return jsonResponse([
          {
            id: 501,
            user: { login: "reviewer1" },
            state: "APPROVED",
            body: "LGTM",
            html_url: "https://github.com/f4ah6o/demo/pull/10#pullrequestreview-501",
          },
        ]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/pulls/10/reviews") {
        return jsonResponse(
          {
            id: 502,
            state: "COMMENTED",
            body: "Looks clean",
            html_url: "https://github.com/f4ah6o/demo/pull/10#pullrequestreview-502",
          },
          200,
        );
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pulls/10/comments") {
        return jsonResponse([
          {
            id: 601,
            user: { login: "reviewer1" },
            path: "src/mcp.ts",
            line: 12,
            side: "RIGHT",
            body: "Nice",
            html_url: "https://github.com/f4ah6o/demo/pull/10#discussion_r601",
            created_at: "2026-12-19T00:00:00Z",
          },
        ]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/pulls/10/comments") {
        return jsonResponse(
          {
            id: 602,
            path: "src/mcp.ts",
            line: 15,
            body: "Check guard",
            html_url: "https://github.com/f4ah6o/demo/pull/10#discussion_r602",
            created_at: "2026-12-19T00:01:00Z",
          },
          201,
        );
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/pulls/10/requested_reviewers") {
        return jsonResponse(
          {
            number: 10,
            requested_reviewers: [{ login: "reviewer2" }],
            html_url: "https://github.com/f4ah6o/demo/pull/10",
            head: { ref: "gemini/phase2", sha: "headsha10" },
            base: { ref: "main" },
          },
          201,
        );
      }
      if (method === "PUT" && url.pathname === "/repos/f4ah6o/demo/pulls/10/update-branch") {
        return jsonResponse({ message: "Updating pull request branch." }, 202);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/commits/headsha10/check-runs") {
        return jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 801,
              name: "verify",
              status: "completed",
              conclusion: "success",
              started_at: "2026-12-19T00:00:00Z",
              completed_at: "2026-12-19T00:00:20Z",
              html_url: "https://github.com/f4ah6o/demo/runs/801",
              output: { title: "All checks passed" },
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/commits/headsha10/status") {
        return jsonResponse({
          state: "success",
          sha: "headsha10",
          total_count: 1,
          statuses: [
            {
              context: "ci/build",
              state: "success",
              description: "Build succeeded",
              target_url: "https://ci.example/1",
              updated_at: "2026-12-19T00:00:20Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected: ${method} ${url.pathname}`);
    };

    const detail = await callMcpTool(mockFetch, "github_get_pull_request", {
      repo: "f4ah6o/demo",
      pull_number: 10,
    });
    expect(detail.data).toMatchObject({ number: 10, mergeable: true, labels: ["enhancement"] });

    const updated = await callMcpTool(mockFetch, "github_update_pull_request", {
      repo: "f4ah6o/demo",
      pull_number: 10,
      title: "feat: phase2 updated",
    });
    expect(updated.data).toMatchObject({ title: "feat: phase2 updated" });

    const commits = await callMcpTool(mockFetch, "github_list_pull_request_commits", {
      repo: "f4ah6o/demo",
      pull_number: 10,
    });
    expect(commits.data).toMatchObject({ count: 1 });

    const reviews = await callMcpTool(mockFetch, "github_list_pull_request_reviews", {
      repo: "f4ah6o/demo",
      pull_number: 10,
    });
    expect(reviews.data).toMatchObject({ count: 1 });

    const createdReview = await callMcpTool(mockFetch, "github_create_pull_request_review", {
      repo: "f4ah6o/demo",
      pull_number: 10,
      event: "COMMENT",
      body: "Looks clean",
    });
    expect(createdReview.data).toMatchObject({ id: 502, state: "COMMENTED" });

    const badReview = await callMcpTool(mockFetch, "github_create_pull_request_review", {
      repo: "f4ah6o/demo",
      pull_number: 10,
      event: "REQUEST_CHANGES",
    });
    expect(badReview.isError).toBe(true);

    const reviewComments = await callMcpTool(
      mockFetch,
      "github_list_pull_request_review_comments",
      {
        repo: "f4ah6o/demo",
        pull_number: 10,
      },
    );
    expect(reviewComments.data).toMatchObject({ count: 1 });

    const createdComment = await callMcpTool(
      mockFetch,
      "github_create_pull_request_review_comment",
      {
        repo: "f4ah6o/demo",
        pull_number: 10,
        body: "Check guard",
        path: "src/mcp.ts",
        commit_id: "headsha10",
        line: 15,
      },
    );
    expect(createdComment.data).toMatchObject({ id: 602, path: "src/mcp.ts" });

    const reviewers = await callMcpTool(mockFetch, "github_request_reviewers", {
      repo: "f4ah6o/demo",
      pull_number: 10,
      reviewers: ["reviewer2"],
    });
    expect(reviewers.data).toMatchObject({ requested_reviewers: ["reviewer2"] });

    const updatedBranch = await callMcpTool(mockFetch, "github_update_pull_request_branch", {
      repo: "f4ah6o/demo",
      pull_number: 10,
    });
    expect(updatedBranch.data).toMatchObject({ pull_number: 10, head: "gemini/phase2" });

    const checks = await callMcpTool(mockFetch, "github_list_check_runs", {
      repo: "f4ah6o/demo",
      ref: "headsha10",
    });
    expect(checks.data).toMatchObject({ total_count: 1 });

    const status = await callMcpTool(mockFetch, "github_get_commit_status", {
      repo: "f4ah6o/demo",
      ref: "headsha10",
    });
    expect(status.data).toMatchObject({ state: "success", total_count: 1 });
  });
});
