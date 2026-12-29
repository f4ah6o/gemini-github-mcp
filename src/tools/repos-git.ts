import { z } from "zod";
import { GitHubApiError, encodeRefPath } from "../github.js";
import {
  assertAllowedRepo,
  assertSafeBranchName,
  assertSafeTagName,
  hasAllowedOwnerRule,
  isAllowedRepo,
} from "../guard.js";
import { type ToolContext, errResult, okJson, resolveReadTarget } from "./helpers.js";

interface RepoSummaryApi {
  full_name: string;
  name: string;
  owner: { login: string };
  private: boolean;
  archived?: boolean;
  disabled?: boolean;
  fork?: boolean;
  description: string | null;
  homepage?: string | null;
  default_branch: string;
  language?: string | null;
  topics?: string[];
  license?: { spdx_id?: string | null; name?: string } | null;
  stargazers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  has_issues?: boolean;
  has_projects?: boolean;
  has_wiki?: boolean;
  html_url: string;
  clone_url?: string;
  pushed_at?: string | null;
  updated_at?: string | null;
}

interface BranchListItemApi {
  name: string;
  protected: boolean;
  commit: { sha: string; url?: string };
}

interface CommitItemApi {
  sha: string;
  html_url?: string;
  commit: {
    message: string;
    author?: { name?: string; email?: string; date?: string } | null;
    committer?: { name?: string; email?: string; date?: string } | null;
  };
  author?: { login?: string } | null;
  parents?: Array<{ sha: string }>;
  stats?: { additions?: number; deletions?: number; total?: number };
  files?: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
  }>;
}

interface CompareResponseApi {
  status: string;
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  html_url: string;
  commits: CommitItemApi[];
  files?: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
  }>;
}

interface TagListItemApi {
  name: string;
  commit: { sha: string };
}

interface ReleaseApi {
  id: number;
  tag_name: string;
  target_commitish: string;
  name: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  html_url: string;
  created_at: string;
  published_at: string | null;
  assets?: Array<{
    id: number;
    name: string;
    size: number;
    download_count: number;
    browser_download_url: string;
  }>;
}

function mapRepoSummary(repo: RepoSummaryApi) {
  return {
    full_name: repo.full_name,
    name: repo.name,
    owner: repo.owner.login,
    private: repo.private,
    archived: Boolean(repo.archived),
    description: repo.description,
    default_branch: repo.default_branch,
    ...(repo.language ? { language: repo.language } : {}),
    ...(repo.topics ? { topics: repo.topics } : {}),
    url: repo.html_url,
    ...(repo.pushed_at ? { pushed_at: repo.pushed_at } : {}),
    ...(repo.updated_at ? { updated_at: repo.updated_at } : {}),
  };
}

function mapRelease(rel: ReleaseApi) {
  return {
    id: rel.id,
    tag_name: rel.tag_name,
    target_commitish: rel.target_commitish,
    name: rel.name,
    ...(rel.body !== undefined ? { body: rel.body } : {}),
    draft: rel.draft,
    prerelease: rel.prerelease,
    url: rel.html_url,
    created_at: rel.created_at,
    published_at: rel.published_at,
    ...(rel.assets
      ? {
          assets: rel.assets.map((a) => ({
            id: a.id,
            name: a.name,
            size: a.size,
            download_count: a.download_count,
            url: a.browser_download_url,
          })),
        }
      : {}),
  };
}

export function registerReposGitTools({
  server,
  github,
  publicGithub,
  guardConfig,
}: ToolContext): void {
  const readCtx = { github, publicGithub, guardConfig };

  server.tool(
    "github_list_repositories",
    "List repositories accessible to the GitHub App installation (filtered by ALLOWED_REPOS), or list public repositories under an external owner/org.",
    {
      owner: z
        .string()
        .min(1)
        .optional()
        .describe("Optional GitHub user or organization login to list repositories for"),
      is_org: z
        .boolean()
        .optional()
        .describe("Set true if owner is an organization (uses /orgs/{owner}/repos)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum repositories to return (default: 30)"),
    },
    async ({ owner, is_org, limit }) => {
      try {
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        let rawRepos: RepoSummaryApi[] = [];

        if (owner?.trim()) {
          const trimmedOwner = owner.trim();
          const encoded = encodeURIComponent(trimmedOwner);
          if (!hasAllowedOwnerRule(trimmedOwner, guardConfig) && guardConfig.allowPublicRead) {
            const endpoint = is_org
              ? `/orgs/${encoded}/repos?per_page=${perPage}&sort=updated`
              : `/users/${encoded}/repos?per_page=${perPage}&sort=updated`;
            rawRepos = await publicGithub.apiRequest<RepoSummaryApi[]>(endpoint);
            const publicOnly = rawRepos
              .filter((r) => !r.private)
              .slice(0, perPage)
              .map(mapRepoSummary);
            return okJson({ count: publicOnly.length, repositories: publicOnly });
          }

          if (is_org) {
            rawRepos = await github.apiRequest<RepoSummaryApi[]>(
              `/orgs/${encoded}/repos?per_page=${perPage}&sort=updated`,
            );
          } else {
            try {
              const instData = await github.apiRequest<{ repositories: RepoSummaryApi[] }>(
                `/installation/repositories?per_page=${perPage}`,
                {},
                trimmedOwner,
              );
              rawRepos = instData.repositories;
            } catch (err) {
              if (err instanceof GitHubApiError && (err.status === 403 || err.status === 404)) {
                rawRepos = await github.apiRequest<RepoSummaryApi[]>(
                  `/users/${encoded}/repos?per_page=${perPage}&sort=updated`,
                );
              } else {
                throw err;
              }
            }
          }
        } else {
          try {
            const instData = await github.apiRequest<{ repositories: RepoSummaryApi[] }>(
              `/installation/repositories?per_page=${perPage}`,
            );
            rawRepos = instData.repositories;
          } catch (err) {
            if (err instanceof GitHubApiError && (err.status === 403 || err.status === 404)) {
              rawRepos = await github.apiRequest<RepoSummaryApi[]>(
                `/user/repos?per_page=${perPage}&sort=updated`,
              );
            } else {
              throw err;
            }
          }
        }

        const filtered = rawRepos
          .filter((r) => isAllowedRepo(r.full_name, guardConfig))
          .slice(0, perPage)
          .map(mapRepoSummary);

        return okJson({ count: filtered.length, repositories: filtered });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_repository",
    "Get detailed metadata for a GitHub repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
    },
    async ({ repo }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const data = await client.apiRequest<RepoSummaryApi>(`/repos/${owner}/${name}`);
        return okJson({
          ...mapRepoSummary(data),
          homepage: data.homepage ?? null,
          fork: Boolean(data.fork),
          disabled: Boolean(data.disabled),
          license: data.license?.spdx_id ?? data.license?.name ?? null,
          stargazers_count: data.stargazers_count ?? 0,
          forks_count: data.forks_count ?? 0,
          open_issues_count: data.open_issues_count ?? 0,
          has_issues: data.has_issues ?? true,
          has_projects: data.has_projects ?? true,
          has_wiki: data.has_wiki ?? true,
          clone_url: data.clone_url,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_repository",
    "Update repository settings (description, homepage, topics, visibility, feature toggles, or default branch) in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      description: z.string().optional().describe("New repository description"),
      homepage: z.string().optional().describe("New homepage URL"),
      private: z.boolean().optional().describe("Set repository private/public visibility"),
      default_branch: z.string().min(1).optional().describe("Change default branch"),
      has_issues: z.boolean().optional().describe("Enable or disable Issues"),
      has_projects: z.boolean().optional().describe("Enable or disable Projects"),
      has_wiki: z.boolean().optional().describe("Enable or disable Wiki"),
      archived: z.boolean().optional().describe("Archive or unarchive repository"),
      topics: z
        .array(z.string().min(1))
        .optional()
        .describe("Replace repository topics list (lowercase alphanumeric and hyphens)"),
    },
    async ({
      repo,
      description,
      homepage,
      private: isPrivate,
      default_branch,
      has_issues,
      has_projects,
      has_wiki,
      archived,
      topics,
    }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const patchBody: Record<string, unknown> = {};
        if (description !== undefined) patchBody.description = description;
        if (homepage !== undefined) patchBody.homepage = homepage;
        if (isPrivate !== undefined) patchBody.private = isPrivate;
        if (default_branch !== undefined) {
          patchBody.default_branch = assertSafeBranchName(default_branch);
        }
        if (has_issues !== undefined) patchBody.has_issues = has_issues;
        if (has_projects !== undefined) patchBody.has_projects = has_projects;
        if (has_wiki !== undefined) patchBody.has_wiki = has_wiki;
        if (archived !== undefined) patchBody.archived = archived;

        let updatedRepo: RepoSummaryApi | undefined;
        if (Object.keys(patchBody).length > 0) {
          updatedRepo = await github.apiRequest<RepoSummaryApi>(`/repos/${owner}/${name}`, {
            method: "PATCH",
            body: JSON.stringify(patchBody),
          });
        }

        let updatedTopics: string[] | undefined;
        if (topics !== undefined) {
          const topicRes = await github.apiRequest<{ names: string[] }>(
            `/repos/${owner}/${name}/topics`,
            {
              method: "PUT",
              body: JSON.stringify({ names: topics }),
            },
          );
          updatedTopics = topicRes.names;
        }

        if (!updatedRepo) {
          updatedRepo = await github.apiRequest<RepoSummaryApi>(`/repos/${owner}/${name}`);
        }

        return okJson({
          ...mapRepoSummary(updatedRepo),
          ...(updatedTopics !== undefined ? { topics: updatedTopics } : {}),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_branches",
    "List branches and their protection status in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      protected_only: z.boolean().optional().describe("Filter to only protected branches"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum branches to return (default: 50)"),
    },
    async ({ repo, protected_only, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 50, 1), 100);
        const query = new URLSearchParams({ per_page: String(perPage) });
        if (protected_only !== undefined) {
          query.set("protected", String(protected_only));
        }
        const branches = await client.apiRequest<BranchListItemApi[]>(
          `/repos/${owner}/${name}/branches?${query.toString()}`,
        );
        return okJson({
          count: branches.length,
          branches: branches.map((b) => ({
            name: b.name,
            sha: b.commit.sha,
            protected: b.protected,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_commits",
    "List commits on a branch or ref in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      sha: z.string().optional().describe("Branch name, tag, or commit SHA to start listing from"),
      path: z.string().optional().describe("Only commits containing this file path"),
      author: z.string().optional().describe("GitHub login or email address to filter commits by"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum commits to return (default: 20)"),
    },
    async ({ repo, sha, path, author, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 20, 1), 100);
        const query = new URLSearchParams({ per_page: String(perPage) });
        if (sha?.trim()) query.set("sha", assertSafeBranchName(sha));
        if (path?.trim()) query.set("path", path.trim());
        if (author?.trim()) query.set("author", author.trim());

        const commits = await client.apiRequest<CommitItemApi[]>(
          `/repos/${owner}/${name}/commits?${query.toString()}`,
        );
        return okJson({
          count: commits.length,
          commits: commits.map((c) => ({
            sha: c.sha,
            message: c.commit.message,
            author: c.author?.login ?? c.commit.author?.name ?? null,
            date: c.commit.author?.date ?? c.commit.committer?.date ?? null,
            url: c.html_url,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_commit",
    "Get commit metadata, stats, and changed file patches for a specific commit ref (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      ref: z.string().min(1).describe("Commit SHA, branch name, or tag"),
    },
    async ({ repo, ref }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const safeRef = assertSafeBranchName(ref);
        const c = await client.apiRequest<CommitItemApi>(
          `/repos/${owner}/${name}/commits/${encodeRefPath(safeRef)}`,
        );
        return okJson({
          sha: c.sha,
          message: c.commit.message,
          author: c.author?.login ?? c.commit.author?.name ?? null,
          date: c.commit.author?.date ?? null,
          parents: (c.parents ?? []).map((p) => p.sha),
          stats: c.stats ?? null,
          url: c.html_url,
          files: (c.files ?? []).map((f) => ({
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            changes: f.changes,
            ...(f.patch !== undefined ? { patch: f.patch } : {}),
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_compare_commits",
    "Compare two branches, tags, or commit SHAs in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      base: z.string().min(1).describe("Base branch, tag, or commit SHA"),
      head: z.string().min(1).describe("Head branch, tag, or commit SHA"),
    },
    async ({ repo, base, head }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const safeBase = assertSafeBranchName(base);
        const safeHead = assertSafeBranchName(head);
        const data = await client.apiRequest<CompareResponseApi>(
          `/repos/${owner}/${name}/compare/${encodeRefPath(safeBase)}...${encodeRefPath(safeHead)}`,
        );
        return okJson({
          status: data.status,
          ahead_by: data.ahead_by,
          behind_by: data.behind_by,
          total_commits: data.total_commits,
          url: data.html_url,
          commits: data.commits.slice(0, 50).map((c) => ({
            sha: c.sha,
            message: c.commit.message,
            author: c.author?.login ?? c.commit.author?.name ?? null,
          })),
          files: (data.files ?? []).map((f) => ({
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            changes: f.changes,
            ...(f.patch !== undefined ? { patch: f.patch } : {}),
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_tags",
    "List git tags in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum tags to return (default: 30)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const tags = await client.apiRequest<TagListItemApi[]>(
          `/repos/${owner}/${name}/tags?per_page=${perPage}`,
        );
        return okJson({
          count: tags.length,
          tags: tags.map((t) => ({ name: t.name, sha: t.commit.sha })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_tag",
    "Create a lightweight or annotated git tag pointing to a commit SHA or branch in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      tag: z.string().min(1).describe('Tag name (e.g. "v1.0.0")'),
      target: z
        .string()
        .min(1)
        .optional()
        .describe("Target commit SHA or branch name (defaults to default branch HEAD)"),
      message: z
        .string()
        .min(1)
        .optional()
        .describe("Optional annotation message (creates an annotated tag when provided)"),
    },
    async ({ repo, tag, target, message }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeTag = assertSafeTagName(tag);
        let commitSha: string;

        if (target && /^[0-9a-f]{40}$/i.test(target.trim())) {
          commitSha = target.trim();
        } else {
          const branch = target
            ? assertSafeBranchName(target)
            : await github.getDefaultBranch(owner, name);
          const refData = await github.apiRequest<{ object: { sha: string } }>(
            `/repos/${owner}/${name}/git/ref/heads/${encodeRefPath(branch)}`,
          );
          commitSha = refData.object.sha;
        }

        let refSha = commitSha;
        if (message?.trim()) {
          const tagObj = await github.apiRequest<{ sha: string }>(
            `/repos/${owner}/${name}/git/tags`,
            {
              method: "POST",
              body: JSON.stringify({
                tag: safeTag,
                message: message.trim(),
                object: commitSha,
                type: "commit",
              }),
            },
          );
          refSha = tagObj.sha;
        }

        const created = await github.apiRequest<{ ref: string; object: { sha: string } }>(
          `/repos/${owner}/${name}/git/refs`,
          {
            method: "POST",
            body: JSON.stringify({
              ref: `refs/tags/${safeTag}`,
              sha: refSha,
            }),
          },
        );

        return okJson({
          tag: safeTag,
          ref: created.ref,
          sha: created.object.sha,
          target_commit_sha: commitSha,
          annotated: Boolean(message?.trim()),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_releases",
    "List GitHub Releases in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum releases to return (default: 20)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 20, 1), 100);
        const releases = await client.apiRequest<ReleaseApi[]>(
          `/repos/${owner}/${name}/releases?per_page=${perPage}`,
        );
        return okJson({
          count: releases.length,
          releases: releases.map(mapRelease),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_release",
    "Create a GitHub Release in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      tag_name: z.string().min(1).describe('Tag name for the release (e.g. "v1.0.0")'),
      target_commitish: z
        .string()
        .min(1)
        .optional()
        .describe("Target branch or commit SHA (defaults to default branch)"),
      name: z.string().optional().describe("Release title"),
      body: z.string().optional().describe("Release notes (Markdown)"),
      draft: z.boolean().optional().describe("Create as a draft release (default: false)"),
      prerelease: z.boolean().optional().describe("Mark as a prerelease (default: false)"),
      generate_release_notes: z
        .boolean()
        .optional()
        .describe("Automatically generate release notes"),
    },
    async ({
      repo,
      tag_name,
      target_commitish,
      name: releaseName,
      body,
      draft,
      prerelease,
      generate_release_notes,
    }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeTag = assertSafeTagName(tag_name);
        const safeTarget = target_commitish ? assertSafeBranchName(target_commitish) : undefined;
        const created = await github.apiRequest<ReleaseApi>(`/repos/${owner}/${name}/releases`, {
          method: "POST",
          body: JSON.stringify({
            tag_name: safeTag,
            ...(safeTarget ? { target_commitish: safeTarget } : {}),
            ...(releaseName !== undefined ? { name: releaseName } : {}),
            ...(body !== undefined ? { body } : {}),
            draft: draft ?? false,
            prerelease: prerelease ?? false,
            ...(generate_release_notes !== undefined ? { generate_release_notes } : {}),
          }),
        });
        return okJson(mapRelease(created));
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_update_release",
    "Update an existing GitHub Release in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      release_id: z.number().int().min(1).describe("Release ID"),
      tag_name: z.string().min(1).optional().describe("Updated tag name"),
      name: z.string().optional().describe("Updated release title"),
      body: z.string().optional().describe("Updated release notes (Markdown)"),
      draft: z.boolean().optional().describe("Draft status"),
      prerelease: z.boolean().optional().describe("Prerelease status"),
    },
    async ({ repo, release_id, tag_name, name: releaseName, body, draft, prerelease }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const patch: Record<string, unknown> = {};
        if (tag_name !== undefined) patch.tag_name = assertSafeTagName(tag_name);
        if (releaseName !== undefined) patch.name = releaseName;
        if (body !== undefined) patch.body = body;
        if (draft !== undefined) patch.draft = draft;
        if (prerelease !== undefined) patch.prerelease = prerelease;

        const updated = await github.apiRequest<ReleaseApi>(
          `/repos/${owner}/${name}/releases/${release_id}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return okJson(mapRelease(updated));
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_delete_release",
    "Delete a GitHub Release by ID in an allowed repository (does not delete the git tag).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      release_id: z.number().int().min(1).describe("Release ID to delete"),
    },
    async ({ repo, release_id }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        await github.apiRequest<void>(`/repos/${owner}/${name}/releases/${release_id}`, {
          method: "DELETE",
        });
        return okJson({ repo: `${owner}/${name}`, release_id, deleted: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );
}
