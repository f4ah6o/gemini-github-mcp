import { z } from "zod";
import { encodeRefPath } from "../github.js";
import {
  GuardError,
  assertAllowedRepo,
  assertSafeBranchName,
  assertValidFilePath,
  assertWritableBranch,
} from "../guard.js";
import { type ToolContext, errResult, okJson, resolveReadTarget } from "./helpers.js";

interface PullRequestDetailApi {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft: boolean;
  merged?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  html_url: string;
  user?: { login?: string } | null;
  labels?: Array<{ name?: string }>;
  assignees?: Array<{ login?: string }>;
  requested_reviewers?: Array<{ login?: string }>;
  commits?: number;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  comments?: number;
  review_comments?: number;
  head: {
    ref: string;
    sha: string;
    repo?: { full_name?: string } | null;
  };
  base: { ref: string; sha?: string };
  created_at?: string;
  updated_at?: string;
}

interface PullCommitApi {
  sha: string;
  html_url?: string;
  commit: {
    message: string;
    author?: { name?: string; date?: string } | null;
  };
  author?: { login?: string } | null;
}

interface PullReviewApi {
  id: number;
  user?: { login?: string } | null;
  state: string;
  body: string;
  commit_id?: string;
  html_url: string;
  submitted_at?: string | null;
}

interface PullReviewCommentApi {
  id: number;
  user?: { login?: string } | null;
  path: string;
  line?: number | null;
  side?: string;
  body: string;
  commit_id?: string;
  in_reply_to_id?: number;
  html_url: string;
  created_at: string;
}

interface CheckRunsListApi {
  total_count: number;
  check_runs: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    started_at: string | null;
    completed_at: string | null;
    html_url: string | null;
    output?: { title?: string | null; summary?: string | null };
  }>;
}

interface CombinedStatusApi {
  state: string;
  sha: string;
  total_count: number;
  statuses: Array<{
    context: string;
    state: string;
    description: string | null;
    target_url: string | null;
    updated_at: string;
  }>;
}

export function registerPullsChecksTools({
  server,
  github,
  publicGithub,
  guardConfig,
}: ToolContext): void {
  const readCtx = { github, publicGithub, guardConfig };

  server.tool(
    "github_get_pull_request",
    "Get full details of a pull request (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
    },
    async ({ repo, pull_number }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const pr = await client.apiRequest<PullRequestDetailApi>(
          `/repos/${owner}/${name}/pulls/${pull_number}`,
        );
        return okJson({
          number: pr.number,
          title: pr.title,
          body: pr.body ?? "",
          state: pr.state,
          draft: pr.draft,
          merged: Boolean(pr.merged),
          mergeable: pr.mergeable ?? null,
          mergeable_state: pr.mergeable_state ?? null,
          author: pr.user?.login ?? null,
          labels: (pr.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
          assignees: (pr.assignees ?? []).map((a) => a.login ?? "").filter(Boolean),
          requested_reviewers: (pr.requested_reviewers ?? [])
            .map((r) => r.login ?? "")
            .filter(Boolean),
          head: pr.head.ref,
          head_sha: pr.head.sha,
          base: pr.base.ref,
          commits: pr.commits ?? 0,
          additions: pr.additions ?? 0,
          deletions: pr.deletions ?? 0,
          changed_files: pr.changed_files ?? 0,
          comments: pr.comments ?? 0,
          review_comments: pr.review_comments ?? 0,
          url: pr.html_url,
          created_at: pr.created_at ?? null,
          updated_at: pr.updated_at ?? null,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_pull_request",
    "Update a pull request's title, body, base branch, or state (open/closed).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      title: z.string().min(1).optional().describe("Updated PR title"),
      body: z.string().optional().describe("Updated PR description (Markdown)"),
      base: z.string().min(1).optional().describe("Updated base branch"),
      state: z.enum(["open", "closed"]).optional().describe("Updated PR state"),
    },
    async ({ repo, pull_number, title, body, base, state }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const patch: Record<string, unknown> = {};
        if (title !== undefined) patch.title = title.trim();
        if (body !== undefined) patch.body = body;
        if (base !== undefined) patch.base = assertSafeBranchName(base);
        if (state !== undefined) patch.state = state;

        const pr = await github.apiRequest<PullRequestDetailApi>(
          `/repos/${owner}/${name}/pulls/${pull_number}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return okJson({
          number: pr.number,
          title: pr.title,
          state: pr.state,
          draft: pr.draft,
          head: pr.head.ref,
          base: pr.base.ref,
          url: pr.html_url,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_pull_request_commits",
    "List commits belonging to a pull request (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum commits to return (default: 50)"),
    },
    async ({ repo, pull_number, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 50, 1), 100);
        const commits = await client.apiRequest<PullCommitApi[]>(
          `/repos/${owner}/${name}/pulls/${pull_number}/commits?per_page=${perPage}`,
        );
        return okJson({
          pull_number,
          count: commits.length,
          commits: commits.map((c) => ({
            sha: c.sha,
            message: c.commit.message,
            author: c.author?.login ?? c.commit.author?.name ?? null,
            date: c.commit.author?.date ?? null,
            url: c.html_url,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_pull_request_reviews",
    "List reviews submitted on a pull request (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
    },
    async ({ repo, pull_number }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const reviews = await client.apiRequest<PullReviewApi[]>(
          `/repos/${owner}/${name}/pulls/${pull_number}/reviews?per_page=100`,
        );
        return okJson({
          pull_number,
          count: reviews.length,
          reviews: reviews.map((r) => ({
            id: r.id,
            author: r.user?.login ?? null,
            state: r.state,
            body: r.body,
            commit_id: r.commit_id ?? null,
            submitted_at: r.submitted_at ?? null,
            url: r.html_url,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_pull_request_review",
    "Submit a pull request review (APPROVE, REQUEST_CHANGES, or COMMENT).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      event: z
        .enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"])
        .describe("Review action: APPROVE, REQUEST_CHANGES, or COMMENT"),
      body: z.string().optional().describe("Review summary body (required for REQUEST_CHANGES)"),
      commit_id: z.string().min(1).optional().describe("Optional commit SHA to review"),
    },
    async ({ repo, pull_number, event, body, commit_id }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        if (event === "REQUEST_CHANGES" && !body?.trim()) {
          throw new GuardError("Review body is required when event is REQUEST_CHANGES.");
        }
        const review = await github.apiRequest<PullReviewApi>(
          `/repos/${owner}/${name}/pulls/${pull_number}/reviews`,
          {
            method: "POST",
            body: JSON.stringify({
              event,
              ...(body !== undefined ? { body } : {}),
              ...(commit_id?.trim() ? { commit_id: commit_id.trim() } : {}),
            }),
          },
        );
        return okJson({
          id: review.id,
          state: review.state,
          body: review.body,
          url: review.html_url,
          submitted_at: review.submitted_at ?? null,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_pull_request_review_comments",
    "List inline code review comments on a pull request (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum comments to return (default: 50)"),
    },
    async ({ repo, pull_number, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 50, 1), 100);
        const comments = await client.apiRequest<PullReviewCommentApi[]>(
          `/repos/${owner}/${name}/pulls/${pull_number}/comments?per_page=${perPage}`,
        );
        return okJson({
          pull_number,
          count: comments.length,
          comments: comments.map((c) => ({
            id: c.id,
            author: c.user?.login ?? null,
            path: c.path,
            line: c.line ?? null,
            side: c.side ?? null,
            body: c.body,
            in_reply_to_id: c.in_reply_to_id ?? null,
            url: c.html_url,
            created_at: c.created_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_pull_request_review_comment",
    "Post an inline review comment on a pull request file/line or reply to an existing review comment.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      body: z.string().min(1).describe("Comment body (Markdown)"),
      in_reply_to: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Existing review comment ID to reply to (omit path/line/commit_id when replying)",
        ),
      path: z.string().min(1).optional().describe("Relative file path in the PR diff"),
      commit_id: z.string().min(1).optional().describe("Head commit SHA of the PR"),
      line: z.number().int().min(1).optional().describe("Line number in the diff"),
      side: z.enum(["LEFT", "RIGHT"]).optional().describe("Diff side (default: RIGHT)"),
    },
    async ({ repo, pull_number, body, in_reply_to, path, commit_id, line, side }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        let payload: Record<string, unknown>;
        if (in_reply_to !== undefined) {
          payload = { body: body.trim(), in_reply_to };
        } else {
          if (!path || !commit_id || !line) {
            throw new GuardError(
              "path, commit_id, and line are required unless in_reply_to is provided.",
            );
          }
          payload = {
            body: body.trim(),
            path: assertValidFilePath(path),
            commit_id: commit_id.trim(),
            line,
            side: side ?? "RIGHT",
          };
        }

        const created = await github.apiRequest<PullReviewCommentApi>(
          `/repos/${owner}/${name}/pulls/${pull_number}/comments`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        );
        return okJson({
          id: created.id,
          path: created.path,
          line: created.line ?? null,
          url: created.html_url,
          created_at: created.created_at,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_request_reviewers",
    "Request user or team reviewers for a pull request.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      reviewers: z.array(z.string().min(1)).optional().describe("GitHub user logins to request"),
      team_reviewers: z.array(z.string().min(1)).optional().describe("Team slugs to request"),
    },
    async ({ repo, pull_number, reviewers, team_reviewers }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        if (
          (!reviewers || reviewers.length === 0) &&
          (!team_reviewers || team_reviewers.length === 0)
        ) {
          throw new GuardError("At least one reviewer or team_reviewer must be provided.");
        }
        const pr = await github.apiRequest<PullRequestDetailApi>(
          `/repos/${owner}/${name}/pulls/${pull_number}/requested_reviewers`,
          {
            method: "POST",
            body: JSON.stringify({
              ...(reviewers ? { reviewers } : {}),
              ...(team_reviewers ? { team_reviewers } : {}),
            }),
          },
        );
        return okJson({
          pull_number: pr.number,
          requested_reviewers: (pr.requested_reviewers ?? [])
            .map((r) => r.login ?? "")
            .filter(Boolean),
          url: pr.html_url,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_pull_request_branch",
    "Update a pull request's head branch with the latest base branch commits (same-repo ALLOWED_BRANCH_PREFIX branches only).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
      expected_head_sha: z
        .string()
        .min(1)
        .optional()
        .describe("Optional expected head SHA to guard against concurrent updates"),
    },
    async ({ repo, pull_number, expected_head_sha }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const pr = await github.getPullRequest(owner, name, pull_number);
        if (pr.state !== "open") {
          throw new GuardError(`Pull request #${pull_number} is not open (state: ${pr.state}).`);
        }
        const canonicalRepo = `${owner}/${name}`.toLowerCase();
        if (pr.head_repo && pr.head_repo.toLowerCase() !== canonicalRepo) {
          throw new GuardError(
            `Updating branch of external fork pull request (${pr.head_repo}) is forbidden.`,
          );
        }
        assertWritableBranch(pr.head, guardConfig);

        const res = await github.apiRequest<{ message?: string; url?: string }>(
          `/repos/${owner}/${name}/pulls/${pull_number}/update-branch`,
          {
            method: "PUT",
            body: JSON.stringify({
              ...(expected_head_sha?.trim() ? { expected_head_sha: expected_head_sha.trim() } : {}),
            }),
          },
        );
        return okJson({
          pull_number,
          head: pr.head,
          base: pr.base,
          message: res.message ?? "Updating pull request branch.",
          url: pr.url,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_check_runs",
    "List Check Runs (CI checks) for a commit SHA, branch, or tag (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      ref: z.string().min(1).describe("Commit SHA, branch name, or tag"),
      status: z
        .enum(["queued", "in_progress", "completed"])
        .optional()
        .describe("Optional status filter"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum check runs to return (default: 50)"),
    },
    async ({ repo, ref, status, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const safeRef = assertSafeBranchName(ref);
        const perPage = Math.min(Math.max(limit ?? 50, 1), 100);
        const query = new URLSearchParams({ per_page: String(perPage) });
        if (status) query.set("status", status);

        const data = await client.apiRequest<CheckRunsListApi>(
          `/repos/${owner}/${name}/commits/${encodeRefPath(safeRef)}/check-runs?${query.toString()}`,
        );
        return okJson({
          total_count: data.total_count,
          check_runs: data.check_runs.map((c) => ({
            id: c.id,
            name: c.name,
            status: c.status,
            conclusion: c.conclusion,
            started_at: c.started_at,
            completed_at: c.completed_at,
            title: c.output?.title ?? null,
            url: c.html_url,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_commit_status",
    "Get the combined commit status and individual status checks for a ref/SHA (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      ref: z.string().min(1).describe("Commit SHA, branch name, or tag"),
    },
    async ({ repo, ref }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const safeRef = assertSafeBranchName(ref);
        const data = await client.apiRequest<CombinedStatusApi>(
          `/repos/${owner}/${name}/commits/${encodeRefPath(safeRef)}/status`,
        );
        return okJson({
          state: data.state,
          sha: data.sha,
          total_count: data.total_count,
          statuses: data.statuses.map((s) => ({
            context: s.context,
            state: s.state,
            description: s.description,
            target_url: s.target_url,
            updated_at: s.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );
}
