import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveGitHubAccessToken } from "./github-auth.js";
import { GitHubClient } from "./github.js";
import {
  GuardError,
  assertAllowedRepo,
  assertSafeBranchName,
  assertValidFileChanges,
  assertValidFilePath,
  assertValidRepoName,
  assertWritableBranch,
  parseGuardConfig,
} from "./guard.js";
import type { Env, FileChange } from "./types.js";
import { APP_VERSION } from "./version.js";

function okJson(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errResult(error: unknown) {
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

export function createGitHubMcpServer(env: Env, fetchImpl?: typeof fetch): McpServer {
  const server = new McpServer({
    name: "gemini-github-mcp",
    version: APP_VERSION,
  });

  const guardConfig = parseGuardConfig(env);
  const github = new GitHubClient(() => resolveGitHubAccessToken(env, fetchImpl), fetchImpl);

  server.tool(
    "github_create_repository",
    "Create a new GitHub repository under the authenticated user or an allowed organization (enforces ALLOWED_REPOS; defaults to private and auto_init=true).",
    {
      name: z.string().min(1).describe('New repository name (e.g. "my-new-repo")'),
      org: z
        .string()
        .min(1)
        .optional()
        .describe("Optional organization name (omit to create under the authenticated user)"),
      description: z.string().optional().describe("Optional repository description"),
      private: z
        .boolean()
        .optional()
        .describe("Create as a private repository (default: true)"),
      auto_init: z
        .boolean()
        .optional()
        .describe(
          "Initialize with a README commit so branches and PRs work immediately (default: true)",
        ),
      gitignore_template: z
        .string()
        .min(1)
        .optional()
        .describe('Optional .gitignore template name (e.g. "Node", "Rust")'),
      license_template: z
        .string()
        .min(1)
        .optional()
        .describe('Optional license template key (e.g. "mit", "apache-2.0")'),
    },
    async ({
      name,
      org,
      description,
      private: isPrivate,
      auto_init,
      gitignore_template,
      license_template,
    }) => {
      try {
        const safeName = assertValidRepoName(name);
        const trimmedOrg = org?.trim();
        const targetOwner = trimmedOrg || (await github.getAuthenticatedUser()).login;
        assertAllowedRepo(`${targetOwner}/${safeName}`, guardConfig);

        const created = await github.createRepository({
          name: safeName,
          org: trimmedOrg || undefined,
          description: description?.trim(),
          private: isPrivate,
          autoInit: auto_init,
          gitignoreTemplate: gitignore_template?.trim(),
          licenseTemplate: license_template?.trim(),
        });
        return okJson(created);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_tree",
    "List files and directories in an allowed GitHub repository branch.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z.string().optional().describe("Branch name (defaults to repository default branch)"),
      path_prefix: z.string().optional().describe("Optional directory prefix filter"),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum entries to return"),
    },
    async ({ repo, branch, path_prefix, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeBranch = branch ? assertSafeBranchName(branch) : undefined;
        const result = await github.listTree(owner, name, safeBranch, path_prefix, limit);
        return okJson(result);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_file",
    "Read a UTF-8 text file and its blob SHA from an allowed GitHub repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      path: z.string().describe("Repository-relative file path"),
      branch: z.string().optional().describe("Branch or ref name (defaults to default branch)"),
    },
    async ({ repo, path, branch }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safePath = assertValidFilePath(path);
        const safeBranch = branch ? assertSafeBranchName(branch) : undefined;
        const file = await github.getFile(owner, name, safePath, safeBranch);
        return okJson(file);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_branch",
    "Create a new working branch (must match ALLOWED_BRANCH_PREFIX, e.g. gemini/*) from a base branch.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      new_branch: z
        .string()
        .describe('New branch name (must start with configured prefix, e.g. "gemini/fix-docs")'),
      base_branch: z
        .string()
        .optional()
        .describe("Base branch to branch from (defaults to default branch)"),
    },
    async ({ repo, new_branch, base_branch }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const writableBranch = assertWritableBranch(new_branch, guardConfig);
        const safeBase = base_branch ? assertSafeBranchName(base_branch) : undefined;
        const created = await github.createBranch(owner, name, writableBranch, safeBase);
        return okJson(created);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_commit_files",
    "Atomically commit and push one or more file additions, updates, or deletions to a working branch via GitHub Git Data API (never force-pushes, never writes to protected branches).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z
        .string()
        .describe('Target working branch (must start with configured prefix, e.g. "gemini/...")'),
      message: z.string().min(1).describe("Commit message"),
      changes: z
        .array(
          z.discriminatedUnion("action", [
            z.object({
              action: z.literal("upsert"),
              path: z.string().describe("Repository-relative file path"),
              content: z.string().describe("Full UTF-8 file content"),
              mode: z
                .enum(["100644", "100755"])
                .optional()
                .describe('Optional git file mode ("100644" regular, "100755" executable)'),
            }),
            z.object({
              action: z.literal("delete"),
              path: z.string().describe("Repository-relative file path to delete"),
            }),
          ]),
        )
        .min(1)
        .describe("List of file changes to include in the commit"),
    },
    async ({ repo, branch, message, changes }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const writableBranch = assertWritableBranch(branch, guardConfig);
        const validatedChanges = assertValidFileChanges(changes as FileChange[], guardConfig);
        const result = await github.commitFiles(
          owner,
          name,
          writableBranch,
          message.trim(),
          validatedChanges,
        );
        return okJson(result);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_pull_request",
    "Open a pull request from an allowed working branch into a base branch.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      head: z
        .string()
        .describe('Head branch name (must start with configured prefix, e.g. "gemini/...")'),
      base: z.string().optional().describe("Base branch (defaults to repository default branch)"),
      title: z.string().min(1).describe("Pull request title"),
      body: z.string().optional().describe("Pull request description (Markdown)"),
      draft: z.boolean().optional().describe("Create as a draft pull request"),
    },
    async ({ repo, head, base, title, body, draft }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeHead = assertWritableBranch(head, guardConfig);
        const safeBase = base ? assertSafeBranchName(base) : undefined;
        const pr = await github.createPullRequest(owner, name, {
          title: title.trim(),
          head: safeHead,
          base: safeBase,
          body,
          draft,
        });
        return okJson(pr);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_merge_pull_request",
    "Merge an open, non-draft pull request in an allowed repository (blocks external fork PRs; optionally deletes the head branch if it matches ALLOWED_BRANCH_PREFIX).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number to merge"),
      merge_method: z
        .enum(["merge", "squash", "rebase"])
        .optional()
        .describe('Merge method: "merge", "squash", or "rebase" (default: "merge")'),
      commit_title: z.string().min(1).optional().describe("Optional custom merge commit title"),
      commit_message: z.string().optional().describe("Optional custom merge commit message"),
      sha: z
        .string()
        .min(1)
        .optional()
        .describe("Optional expected head commit SHA to guard against concurrent updates"),
      delete_branch: z
        .boolean()
        .optional()
        .describe(
          "Delete the head branch after merging (only permitted for branches matching ALLOWED_BRANCH_PREFIX)",
        ),
    },
    async ({
      repo,
      pull_number,
      merge_method,
      commit_title,
      commit_message,
      sha,
      delete_branch,
    }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const pr = await github.getPullRequest(owner, name, pull_number);

        if (pr.state !== "open") {
          throw new GuardError(`Pull request #${pull_number} is not open (state: ${pr.state}).`);
        }
        if (pr.draft) {
          throw new GuardError(`Pull request #${pull_number} is a draft and cannot be merged.`);
        }
        const canonicalRepo = `${owner}/${name}`.toLowerCase();
        if (pr.head_repo && pr.head_repo.toLowerCase() !== canonicalRepo) {
          throw new GuardError(
            `Merging pull requests from external forks (${pr.head_repo}) is forbidden.`,
          );
        }
        if (delete_branch) {
          assertWritableBranch(pr.head, guardConfig);
        }

        const merged = await github.mergePullRequest(owner, name, pull_number, {
          mergeMethod: merge_method,
          commitTitle: commit_title?.trim(),
          commitMessage: commit_message,
          sha: sha?.trim(),
        });

        let branchDeleted = false;
        let deleteBranchNote: string | undefined;
        if (delete_branch && merged.merged) {
          try {
            await github.deleteBranch(owner, name, pr.head);
            branchDeleted = true;
          } catch (deleteError) {
            deleteBranchNote =
              deleteError instanceof Error ? deleteError.message : String(deleteError);
          }
        }

        return okJson({
          ...merged,
          url: pr.url,
          head: pr.head,
          base: pr.base,
          branch_deleted: branchDeleted,
          ...(deleteBranchNote ? { delete_branch_note: deleteBranchNote } : {}),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_close_pull_request",
    "Close an open pull request in an allowed repository (optionally posts a closing comment and deletes the head branch if it is in the same repo and matches ALLOWED_BRANCH_PREFIX).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number to close"),
      comment: z
        .string()
        .min(1)
        .optional()
        .describe("Optional closing comment (Markdown) to post before closing"),
      delete_branch: z
        .boolean()
        .optional()
        .describe(
          "Delete the head branch after closing (only permitted for same-repo branches matching ALLOWED_BRANCH_PREFIX)",
        ),
    },
    async ({ repo, pull_number, comment, delete_branch }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const pr = await github.getPullRequest(owner, name, pull_number);

        if (pr.state !== "open") {
          throw new GuardError(`Pull request #${pull_number} is not open (state: ${pr.state}).`);
        }

        const canonicalRepo = `${owner}/${name}`.toLowerCase();
        if (delete_branch) {
          if (pr.head_repo && pr.head_repo.toLowerCase() !== canonicalRepo) {
            throw new GuardError(
              `Deleting head branch of external fork pull request (${pr.head_repo}) is forbidden.`,
            );
          }
          assertWritableBranch(pr.head, guardConfig);
        }

        let commentUrl: string | undefined;
        if (comment?.trim()) {
          const posted = await github.addComment(owner, name, pull_number, comment.trim());
          commentUrl = posted.url;
        }

        const closed = await github.closePullRequest(owner, name, pull_number);

        let branchDeleted = false;
        let deleteBranchNote: string | undefined;
        if (delete_branch) {
          try {
            await github.deleteBranch(owner, name, pr.head);
            branchDeleted = true;
          } catch (deleteError) {
            deleteBranchNote =
              deleteError instanceof Error ? deleteError.message : String(deleteError);
          }
        }

        return okJson({
          ...closed,
          ...(commentUrl ? { comment_url: commentUrl } : {}),
          branch_deleted: branchDeleted,
          ...(deleteBranchNote ? { delete_branch_note: deleteBranchNote } : {}),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_pull_requests",
    "List pull requests in an allowed repository to check existing PRs before opening a new one.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      state: z
        .enum(["open", "closed", "all"])
        .optional()
        .describe("PR state filter (default: open)"),
    },
    async ({ repo, state }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const prs = await github.listPullRequests(owner, name, state ?? "open");
        return okJson({ count: prs.length, pull_requests: prs });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_pull_request_diff",
    "Fetch changed files and unified diff patches for a pull request.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      pull_number: z.number().int().min(1).describe("Pull request number"),
    },
    async ({ repo, pull_number }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const files = await github.getPullRequestFiles(owner, name, pull_number);
        return okJson({ pull_number, files_count: files.length, files });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_issues",
    "List issues (excluding pull requests) in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      state: z
        .enum(["open", "closed", "all"])
        .optional()
        .describe("Issue state filter (default: open)"),
      labels: z.string().optional().describe("Comma-separated label names filter"),
    },
    async ({ repo, state, labels }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const issues = await github.listIssues(owner, name, { state, labels });
        return okJson({ count: issues.length, issues });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_issue",
    "Create a new issue in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      title: z.string().min(1).describe("Issue title"),
      body: z.string().optional().describe("Issue body (Markdown)"),
      labels: z.array(z.string().min(1)).optional().describe("Optional list of label names"),
    },
    async ({ repo, title, body, labels }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const issue = await github.createIssue(owner, name, {
          title: title.trim(),
          body,
          labels,
        });
        return okJson(issue);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_add_comment",
    "Post a comment to an issue or pull request in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      number: z.number().int().min(1).describe("Issue or pull request number"),
      body: z.string().min(1).describe("Comment body (Markdown)"),
    },
    async ({ repo, number, body }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const comment = await github.addComment(owner, name, number, body.trim());
        return okJson(comment);
      } catch (error) {
        return errResult(error);
      }
    },
  );

  return server;
}
