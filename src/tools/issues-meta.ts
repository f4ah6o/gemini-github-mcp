import { z } from "zod";
import { assertAllowedRepo } from "../guard.js";
import { type ToolContext, errResult, okJson, resolveReadTarget } from "./helpers.js";

interface IssueDetailApi {
  number: number;
  title: string;
  body: string | null;
  state: string;
  state_reason?: string | null;
  html_url: string;
  user?: { login?: string } | null;
  labels: Array<{ name?: string }>;
  assignees?: Array<{ login?: string }>;
  milestone?: { number: number; title: string; state: string } | null;
  comments?: number;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
}

interface IssueCommentApi {
  id: number;
  body?: string;
  user?: { login?: string } | null;
  html_url: string;
  created_at: string;
  updated_at?: string;
}

interface LabelApi {
  name: string;
  color: string;
  description: string | null;
}

interface MilestoneApi {
  number: number;
  title: string;
  state: string;
  description: string | null;
  due_on: string | null;
  open_issues: number;
  closed_issues: number;
  html_url: string;
}

function mapIssueDetail(issue: IssueDetailApi) {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state,
    state_reason: issue.state_reason ?? null,
    author: issue.user?.login ?? null,
    labels: issue.labels.map((l) => l.name ?? "").filter(Boolean),
    assignees: (issue.assignees ?? []).map((a) => a.login ?? "").filter(Boolean),
    milestone: issue.milestone
      ? {
          number: issue.milestone.number,
          title: issue.milestone.title,
          state: issue.milestone.state,
        }
      : null,
    comments: issue.comments ?? 0,
    url: issue.html_url,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    closed_at: issue.closed_at ?? null,
  };
}

function mapMilestone(m: MilestoneApi) {
  return {
    number: m.number,
    title: m.title,
    state: m.state,
    description: m.description,
    due_on: m.due_on,
    open_issues: m.open_issues,
    closed_issues: m.closed_issues,
    url: m.html_url,
  };
}

export function registerIssuesMetaTools({
  server,
  github,
  publicGithub,
  guardConfig,
}: ToolContext): void {
  const readCtx = { github, publicGithub, guardConfig };

  server.tool(
    "github_get_issue",
    "Get full details of an issue (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      issue_number: z.number().int().min(1).describe("Issue number"),
    },
    async ({ repo, issue_number }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const issue = await client.apiRequest<IssueDetailApi>(
          `/repos/${owner}/${name}/issues/${issue_number}`,
        );
        return okJson(mapIssueDetail(issue));
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_issue",
    "Update an issue's title, body, state, labels, assignees, or milestone in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      issue_number: z.number().int().min(1).describe("Issue number"),
      title: z.string().min(1).optional().describe("Updated issue title"),
      body: z.string().optional().describe("Updated issue body (Markdown)"),
      state: z.enum(["open", "closed"]).optional().describe("Updated issue state"),
      state_reason: z
        .enum(["completed", "not_planned", "reopened"])
        .optional()
        .describe("Optional state reason"),
      labels: z.array(z.string().min(1)).optional().describe("Replace labels list"),
      assignees: z.array(z.string().min(1)).optional().describe("Replace assignees list"),
      milestone: z
        .number()
        .int()
        .min(1)
        .nullable()
        .optional()
        .describe("Milestone number (or null to clear)"),
    },
    async ({
      repo,
      issue_number,
      title,
      body,
      state,
      state_reason,
      labels,
      assignees,
      milestone,
    }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const patch: Record<string, unknown> = {};
        if (title !== undefined) patch.title = title.trim();
        if (body !== undefined) patch.body = body;
        if (state !== undefined) patch.state = state;
        if (state_reason !== undefined) patch.state_reason = state_reason;
        if (labels !== undefined) patch.labels = labels;
        if (assignees !== undefined) patch.assignees = assignees;
        if (milestone !== undefined) patch.milestone = milestone;

        const updated = await github.apiRequest<IssueDetailApi>(
          `/repos/${owner}/${name}/issues/${issue_number}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return okJson(mapIssueDetail(updated));
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_comments",
    "List comments on an issue or pull request (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      number: z.number().int().min(1).describe("Issue or pull request number"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum comments to return (default: 50)"),
    },
    async ({ repo, number, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 50, 1), 100);
        const comments = await client.apiRequest<IssueCommentApi[]>(
          `/repos/${owner}/${name}/issues/${number}/comments?per_page=${perPage}`,
        );
        return okJson({
          number,
          count: comments.length,
          comments: comments.map((c) => ({
            id: c.id,
            author: c.user?.login ?? null,
            body: c.body ?? "",
            url: c.html_url,
            created_at: c.created_at,
            updated_at: c.updated_at ?? null,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_comment",
    "Edit an existing issue or pull request comment by comment ID.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      comment_id: z.number().int().min(1).describe("Comment ID"),
      body: z.string().min(1).describe("Updated comment body (Markdown)"),
    },
    async ({ repo, comment_id, body }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const updated = await github.apiRequest<IssueCommentApi>(
          `/repos/${owner}/${name}/issues/comments/${comment_id}`,
          {
            method: "PATCH",
            body: JSON.stringify({ body: body.trim() }),
          },
        );
        return okJson({
          id: updated.id,
          url: updated.html_url,
          updated_at: updated.updated_at ?? null,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_delete_comment",
    "Delete an issue or pull request comment by comment ID.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      comment_id: z.number().int().min(1).describe("Comment ID to delete"),
    },
    async ({ repo, comment_id }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        await github.apiRequest<void>(`/repos/${owner}/${name}/issues/comments/${comment_id}`, {
          method: "DELETE",
        });
        return okJson({ repo: `${owner}/${name}`, comment_id, deleted: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_labels",
    "List labels defined in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum labels to return (default: 100)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 100, 1), 100);
        const labels = await client.apiRequest<LabelApi[]>(
          `/repos/${owner}/${name}/labels?per_page=${perPage}`,
        );
        return okJson({
          count: labels.length,
          labels: labels.map((l) => ({
            name: l.name,
            color: l.color,
            description: l.description,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_label",
    "Create a new label in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      name: z.string().min(1).describe("Label name"),
      color: z
        .string()
        .regex(/^#?[0-9a-fA-F]{6}$/)
        .describe('Hex color code (6 hex chars, e.g. "0e8a16")'),
      description: z.string().optional().describe("Optional label description"),
    },
    async ({ repo, name: labelName, color, description }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const created = await github.apiRequest<LabelApi>(`/repos/${owner}/${name}/labels`, {
          method: "POST",
          body: JSON.stringify({
            name: labelName.trim(),
            color: color.replace(/^#/, ""),
            ...(description !== undefined ? { description } : {}),
          }),
        });
        return okJson({
          name: created.name,
          color: created.color,
          description: created.description,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_label",
    "Update an existing label's name, color, or description in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      name: z.string().min(1).describe("Current label name"),
      new_name: z.string().min(1).optional().describe("New label name"),
      color: z
        .string()
        .regex(/^#?[0-9a-fA-F]{6}$/)
        .optional()
        .describe("Updated 6-char hex color"),
      description: z.string().optional().describe("Updated description"),
    },
    async ({ repo, name: labelName, new_name, color, description }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const patch: Record<string, unknown> = {};
        if (new_name !== undefined) patch.new_name = new_name.trim();
        if (color !== undefined) patch.color = color.replace(/^#/, "");
        if (description !== undefined) patch.description = description;

        const updated = await github.apiRequest<LabelApi>(
          `/repos/${owner}/${name}/labels/${encodeURIComponent(labelName.trim())}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return okJson({
          name: updated.name,
          color: updated.color,
          description: updated.description,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_delete_label",
    "Delete a label by name in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      name: z.string().min(1).describe("Label name to delete"),
    },
    async ({ repo, name: labelName }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        await github.apiRequest<void>(
          `/repos/${owner}/${name}/labels/${encodeURIComponent(labelName.trim())}`,
          { method: "DELETE" },
        );
        return okJson({ repo: `${owner}/${name}`, name: labelName.trim(), deleted: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_milestones",
    "List milestones in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      state: z
        .enum(["open", "closed", "all"])
        .optional()
        .describe("Milestone state filter (default: open)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum milestones to return (default: 30)"),
    },
    async ({ repo, state, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const query = new URLSearchParams({
          state: state ?? "open",
          per_page: String(perPage),
        });
        const items = await client.apiRequest<MilestoneApi[]>(
          `/repos/${owner}/${name}/milestones?${query.toString()}`,
        );
        return okJson({
          count: items.length,
          milestones: items.map(mapMilestone),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_milestone",
    "Create a milestone in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      title: z.string().min(1).describe("Milestone title"),
      description: z.string().optional().describe("Optional milestone description"),
      due_on: z
        .string()
        .optional()
        .describe("Optional due date in ISO 8601 format (YYYY-MM-DDTHH:MM:SSZ)"),
      state: z.enum(["open", "closed"]).optional().describe("Initial state (default: open)"),
    },
    async ({ repo, title, description, due_on, state }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const created = await github.apiRequest<MilestoneApi>(
          `/repos/${owner}/${name}/milestones`,
          {
            method: "POST",
            body: JSON.stringify({
              title: title.trim(),
              ...(description !== undefined ? { description } : {}),
              ...(due_on !== undefined ? { due_on } : {}),
              ...(state !== undefined ? { state } : {}),
            }),
          },
        );
        return okJson(mapMilestone(created));
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_milestone",
    "Update or close a milestone in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      milestone_number: z.number().int().min(1).describe("Milestone number"),
      title: z.string().min(1).optional().describe("Updated title"),
      description: z.string().optional().describe("Updated description"),
      due_on: z.string().nullable().optional().describe("Updated due date or null to clear"),
      state: z.enum(["open", "closed"]).optional().describe("Updated state"),
    },
    async ({ repo, milestone_number, title, description, due_on, state }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const patch: Record<string, unknown> = {};
        if (title !== undefined) patch.title = title.trim();
        if (description !== undefined) patch.description = description;
        if (due_on !== undefined) patch.due_on = due_on;
        if (state !== undefined) patch.state = state;

        const updated = await github.apiRequest<MilestoneApi>(
          `/repos/${owner}/${name}/milestones/${milestone_number}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return okJson(mapMilestone(updated));
      } catch (error) {
        return errResult(error);
      }
    },
  );
}
