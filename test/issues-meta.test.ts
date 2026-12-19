import { describe, expect, it } from "vitest";
import { callMcpTool, jsonResponse } from "./test-helpers.js";

describe("Phase 3 tools: issues, comments, labels, and milestones", () => {
  it("supports issue detail/update, comments CRUD, labels CRUD, and milestones CRUD", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/issues/5") {
        return jsonResponse({
          number: 5,
          title: "Bug: crash",
          body: "Repro steps",
          state: "open",
          html_url: "https://github.com/f4ah6o/demo/issues/5",
          user: { login: "f4ah6o" },
          labels: [{ name: "bug" }],
          assignees: [{ login: "f4ah6o" }],
          milestone: { number: 1, title: "v1.0", state: "open" },
          comments: 1,
          created_at: "2026-12-19T00:00:00Z",
          updated_at: "2026-12-19T00:00:00Z",
        });
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/issues/5") {
        return jsonResponse({
          number: 5,
          title: "Bug: crash (fixed)",
          body: "Fixed",
          state: "closed",
          state_reason: "completed",
          html_url: "https://github.com/f4ah6o/demo/issues/5",
          labels: [{ name: "bug" }],
          created_at: "2026-12-19T00:00:00Z",
          updated_at: "2026-12-19T01:00:00Z",
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/issues/5/comments") {
        return jsonResponse([
          {
            id: 901,
            user: { login: "f4ah6o" },
            body: "Investigating",
            html_url: "https://github.com/f4ah6o/demo/issues/5#issuecomment-901",
            created_at: "2026-12-19T00:10:00Z",
          },
        ]);
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/issues/comments/901") {
        return jsonResponse({
          id: 901,
          html_url: "https://github.com/f4ah6o/demo/issues/5#issuecomment-901",
          created_at: "2026-12-19T00:10:00Z",
          updated_at: "2026-12-19T00:20:00Z",
        });
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/issues/comments/901") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/labels") {
        return jsonResponse([{ name: "bug", color: "d73a4a", description: "Bug report" }]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/labels") {
        return jsonResponse({ name: "priority", color: "0e8a16", description: "High" }, 201);
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/labels/priority") {
        return jsonResponse({ name: "p1", color: "ff0000", description: "Urgent" });
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/labels/p1") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/milestones") {
        return jsonResponse([
          {
            number: 1,
            title: "v1.0",
            state: "open",
            description: "First release",
            due_on: null,
            open_issues: 2,
            closed_issues: 3,
            html_url: "https://github.com/f4ah6o/demo/milestone/1",
          },
        ]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/milestones") {
        return jsonResponse(
          {
            number: 2,
            title: "v2.0",
            state: "open",
            description: "Next",
            due_on: null,
            open_issues: 0,
            closed_issues: 0,
            html_url: "https://github.com/f4ah6o/demo/milestone/2",
          },
          201,
        );
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/milestones/2") {
        return jsonResponse({
          number: 2,
          title: "v2.0",
          state: "closed",
          description: "Done",
          due_on: null,
          open_issues: 0,
          closed_issues: 5,
          html_url: "https://github.com/f4ah6o/demo/milestone/2",
        });
      }
      throw new Error(`Unexpected: ${method} ${url.pathname}`);
    };

    const issue = await callMcpTool(mockFetch, "github_get_issue", {
      repo: "f4ah6o/demo",
      issue_number: 5,
    });
    expect(issue.data).toMatchObject({ number: 5, labels: ["bug"] });

    const updatedIssue = await callMcpTool(mockFetch, "github_update_issue", {
      repo: "f4ah6o/demo",
      issue_number: 5,
      state: "closed",
      state_reason: "completed",
    });
    expect(updatedIssue.data).toMatchObject({ state: "closed", state_reason: "completed" });

    const comments = await callMcpTool(mockFetch, "github_list_comments", {
      repo: "f4ah6o/demo",
      number: 5,
    });
    expect(comments.data).toMatchObject({ count: 1 });

    const updatedComment = await callMcpTool(mockFetch, "github_update_comment", {
      repo: "f4ah6o/demo",
      comment_id: 901,
      body: "Fixed!",
    });
    expect(updatedComment.data).toMatchObject({ id: 901 });

    const deletedComment = await callMcpTool(mockFetch, "github_delete_comment", {
      repo: "f4ah6o/demo",
      comment_id: 901,
    });
    expect(deletedComment.data).toEqual({ repo: "f4ah6o/demo", comment_id: 901, deleted: true });

    const labels = await callMcpTool(mockFetch, "github_list_labels", { repo: "f4ah6o/demo" });
    expect(labels.data).toMatchObject({ count: 1 });

    const createdLabel = await callMcpTool(mockFetch, "github_create_label", {
      repo: "f4ah6o/demo",
      name: "priority",
      color: "#0e8a16",
      description: "High",
    });
    expect(createdLabel.data).toMatchObject({ name: "priority", color: "0e8a16" });

    const updatedLabel = await callMcpTool(mockFetch, "github_update_label", {
      repo: "f4ah6o/demo",
      name: "priority",
      new_name: "p1",
      color: "ff0000",
    });
    expect(updatedLabel.data).toMatchObject({ name: "p1", color: "ff0000" });

    const deletedLabel = await callMcpTool(mockFetch, "github_delete_label", {
      repo: "f4ah6o/demo",
      name: "p1",
    });
    expect(deletedLabel.data).toEqual({ repo: "f4ah6o/demo", name: "p1", deleted: true });

    const milestones = await callMcpTool(mockFetch, "github_list_milestones", {
      repo: "f4ah6o/demo",
    });
    expect(milestones.data).toMatchObject({ count: 1 });

    const createdMilestone = await callMcpTool(mockFetch, "github_create_milestone", {
      repo: "f4ah6o/demo",
      title: "v2.0",
      description: "Next",
    });
    expect(createdMilestone.data).toMatchObject({ number: 2, title: "v2.0" });

    const updatedMilestone = await callMcpTool(mockFetch, "github_update_milestone", {
      repo: "f4ah6o/demo",
      milestone_number: 2,
      state: "closed",
    });
    expect(updatedMilestone.data).toMatchObject({ number: 2, state: "closed" });
  });
});
