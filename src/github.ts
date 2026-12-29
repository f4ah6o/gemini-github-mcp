import { GuardError } from "./guard.js";
import { PatchError, applyFilePatch } from "./patch.js";
import type { FileChange, FileMode, PatchedFileSummary } from "./types.js";
import { APP_VERSION } from "./version.js";

const GITHUB_API_BASE = "https://api.github.com";

export type MergeMethod = "merge" | "squash" | "rebase";

export class GitHubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(`GitHub API error (${status}): ${message}`);
    this.name = "GitHubApiError";
  }
}

interface GitHubRepoResponse {
  default_branch: string;
}

interface GitHubUserResponse {
  login: string;
}

interface GitHubCreatedRepoResponse {
  full_name: string;
  name: string;
  owner: { login: string };
  private: boolean;
  description: string | null;
  default_branch: string;
  html_url: string;
  clone_url: string;
}

interface GitHubRefResponse {
  ref: string;
  object: {
    sha: string;
    type: string;
  };
}

interface GitHubCommitResponse {
  sha: string;
  html_url?: string;
  tree: {
    sha: string;
  };
}

interface GitHubTreeResponse {
  sha: string;
  truncated: boolean;
  tree: Array<{
    path: string;
    mode: string;
    type: "blob" | "tree" | "commit";
    sha: string;
    size?: number;
  }>;
}

interface GitHubContentResponse {
  type: string;
  path: string;
  sha: string;
  size: number;
  encoding?: string;
  content?: string;
  html_url?: string;
}

interface GitHubBlobResponse {
  sha: string;
}

interface GitHubPullRequestResponse {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  merged?: boolean;
  html_url: string;
  head: {
    ref: string;
    sha: string;
    repo?: { full_name?: string } | null;
  };
  base: { ref: string };
}

interface GitHubMergeResponse {
  sha: string;
  merged: boolean;
  message: string;
}

interface GitHubPullRequestFileResponse {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

interface GitHubIssueResponse {
  number: number;
  title: string;
  state: string;
  html_url: string;
  labels: Array<{ name?: string }>;
  pull_request?: unknown;
  created_at: string;
  updated_at: string;
}

interface GitHubCommentResponse {
  id: number;
  html_url: string;
  created_at: string;
}

interface GitHubWorkflowRunResponse {
  id: number;
  name: string | null;
  display_title?: string;
  run_number: number;
  status: string | null;
  conclusion: string | null;
  event: string;
  head_branch: string | null;
  head_sha: string;
  html_url: string;
  created_at: string;
  updated_at: string;
}

interface GitHubWorkflowRunsListResponse {
  total_count: number;
  workflow_runs: GitHubWorkflowRunResponse[];
}

interface GitHubWorkflowJobResponse {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
  steps?: Array<{
    name: string;
    number: number;
    status: string;
    conclusion: string | null;
  }>;
}

interface GitHubWorkflowJobsListResponse {
  total_count: number;
  jobs: GitHubWorkflowJobResponse[];
}

interface GitHubArtifactResponse {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  created_at: string | null;
  expires_at: string | null;
  workflow_run?: { id?: number } | null;
}

interface GitHubArtifactsListResponse {
  total_count: number;
  artifacts: GitHubArtifactResponse[];
}

export function encodeRefPath(ref: string): string {
  return ref
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function decodeBase64Utf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function extractOwnerFromPath(path: string): string | undefined {
  const match = path.match(/^\/(?:repos|orgs|users)\/([^/?#]+)/);
  if (!match?.[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export class GitHubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly getToken: (owner?: string) => Promise<string | undefined>;

  constructor(
    tokenOrProvider: string | ((owner?: string) => Promise<string | undefined>),
    fetchImpl?: typeof fetch,
  ) {
    if (typeof tokenOrProvider === "string") {
      if (!tokenOrProvider) {
        throw new Error("GITHUB_TOKEN is not configured.");
      }
      this.getToken = async () => tokenOrProvider;
    } else {
      this.getToken = tokenOrProvider;
    }
    // Wrap global fetch so Cloudflare Workers does not throw Illegal invocation on `this.fetchImpl(...)`.
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  public async apiRequest<T>(
    path: string,
    init: RequestInit = {},
    ownerOverride?: string,
  ): Promise<T> {
    const token = await this.getToken(ownerOverride ?? extractOwnerFromPath(path));
    const res = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "User-Agent": `gemini-github-mcp/${APP_VERSION}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });

    if (!res.ok) {
      let detail = res.statusText;
      try {
        const body = (await res.json()) as { message?: string };
        if (body.message) detail = body.message;
      } catch {
        // ignore JSON parse failure
      }
      throw new GitHubApiError(res.status, detail);
    }

    if (res.status === 204) {
      return undefined as T;
    }

    const raw = await res.text();
    if (!raw.trim()) {
      return undefined as T;
    }

    return JSON.parse(raw) as T;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    return this.apiRequest<T>(path, init);
  }

  private async requestRedirectedDownload(path: string): Promise<Response> {
    const token = await this.getToken(extractOwnerFromPath(path));
    const res = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "User-Agent": `gemini-github-mcp/${APP_VERSION}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new GitHubApiError(res.status, "Missing redirect Location header.");
      }
      // Follow signed storage URL without forwarding the GitHub Authorization header.
      const downloadRes = await this.fetchImpl(location, {
        method: "GET",
        headers: {
          "User-Agent": `gemini-github-mcp/${APP_VERSION}`,
        },
      });
      if (!downloadRes.ok) {
        throw new GitHubApiError(downloadRes.status, downloadRes.statusText);
      }
      return downloadRes;
    }

    if (!res.ok) {
      let detail = res.statusText;
      try {
        const body = (await res.json()) as { message?: string };
        if (body.message) detail = body.message;
      } catch {
        // ignore JSON parse failure
      }
      throw new GitHubApiError(res.status, detail);
    }

    return res;
  }

  async getAuthenticatedUser(): Promise<{ login: string }> {
    const data = await this.request<GitHubUserResponse>("/user");
    return { login: data.login };
  }

  async createRepository(params: {
    name: string;
    org?: string;
    description?: string;
    private?: boolean;
    autoInit?: boolean;
    gitignoreTemplate?: string;
    licenseTemplate?: string;
  }): Promise<{
    full_name: string;
    name: string;
    owner: string;
    private: boolean;
    description: string | null;
    default_branch: string;
    url: string;
    clone_url: string;
  }> {
    const endpoint = params.org ? `/orgs/${encodeURIComponent(params.org)}/repos` : "/user/repos";

    const repo = await this.request<GitHubCreatedRepoResponse>(endpoint, {
      method: "POST",
      body: JSON.stringify({
        name: params.name,
        private: params.private ?? true,
        auto_init: params.autoInit ?? true,
        ...(params.description !== undefined ? { description: params.description } : {}),
        ...(params.gitignoreTemplate ? { gitignore_template: params.gitignoreTemplate } : {}),
        ...(params.licenseTemplate ? { license_template: params.licenseTemplate } : {}),
      }),
    });

    return {
      full_name: repo.full_name,
      name: repo.name,
      owner: repo.owner.login,
      private: repo.private,
      description: repo.description,
      default_branch: repo.default_branch,
      url: repo.html_url,
      clone_url: repo.clone_url,
    };
  }

  async getDefaultBranch(owner: string, repo: string): Promise<string> {
    const data = await this.request<GitHubRepoResponse>(`/repos/${owner}/${repo}`);
    return data.default_branch;
  }

  async listTree(
    owner: string,
    repo: string,
    ref?: string,
    pathPrefix?: string,
    limit = 200,
  ): Promise<{
    branch: string;
    truncated: boolean;
    total_matched: number;
    entries: Array<{ path: string; type: string; size?: number }>;
  }> {
    const branch = ref ?? (await this.getDefaultBranch(owner, repo));
    const refData = await this.request<GitHubRefResponse>(
      `/repos/${owner}/${repo}/git/ref/heads/${encodeRefPath(branch)}`,
    );
    const commit = await this.request<GitHubCommitResponse>(
      `/repos/${owner}/${repo}/git/commits/${refData.object.sha}`,
    );
    const tree = await this.request<GitHubTreeResponse>(
      `/repos/${owner}/${repo}/git/trees/${commit.tree.sha}?recursive=1`,
    );

    const normalizedPrefix = pathPrefix?.replace(/^\/+|\/+$/g, "");
    const matched = tree.tree.filter((entry) => {
      if (!normalizedPrefix) return true;
      return entry.path === normalizedPrefix || entry.path.startsWith(`${normalizedPrefix}/`);
    });

    const capped = matched.slice(0, Math.min(Math.max(limit, 1), 1000)).map((entry) => ({
      path: entry.path,
      type: entry.type,
      ...(entry.size !== undefined ? { size: entry.size } : {}),
    }));

    return {
      branch,
      truncated: tree.truncated || matched.length > capped.length,
      total_matched: matched.length,
      entries: capped,
    };
  }

  async getFile(
    owner: string,
    repo: string,
    path: string,
    ref?: string,
  ): Promise<{
    path: string;
    sha: string;
    size: number;
    content: string;
    html_url?: string;
  }> {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const data = await this.request<GitHubContentResponse>(
      `/repos/${owner}/${repo}/contents/${encodeRefPath(path)}${query}`,
    );
    if (data.type !== "file") {
      throw new Error(`Path "${path}" is not a regular file (type: ${data.type}).`);
    }
    if (data.size > 0 && (data.encoding !== "base64" || data.content === undefined)) {
      throw new Error(
        `File "${path}" (${data.size} bytes) cannot be decoded as inline UTF-8 content (encoding: ${data.encoding ?? "none"}). Files larger than 1 MB are not supported by github_get_file.`,
      );
    }
    const content =
      data.encoding === "base64" && data.content !== undefined
        ? decodeBase64Utf8(data.content)
        : (data.content ?? "");

    return {
      path: data.path,
      sha: data.sha,
      size: data.size,
      content,
      ...(data.html_url ? { html_url: data.html_url } : {}),
    };
  }

  async createBranch(
    owner: string,
    repo: string,
    newBranch: string,
    baseBranch?: string,
  ): Promise<{
    branch: string;
    base_branch: string;
    sha: string;
  }> {
    const resolvedBase = baseBranch ?? (await this.getDefaultBranch(owner, repo));
    const baseRef = await this.request<GitHubRefResponse>(
      `/repos/${owner}/${repo}/git/ref/heads/${encodeRefPath(resolvedBase)}`,
    );

    const created = await this.request<GitHubRefResponse>(`/repos/${owner}/${repo}/git/refs`, {
      method: "POST",
      body: JSON.stringify({
        ref: `refs/heads/${newBranch}`,
        sha: baseRef.object.sha,
      }),
    });

    return {
      branch: newBranch,
      base_branch: resolvedBase,
      sha: created.object.sha,
    };
  }

  async deleteBranch(owner: string, repo: string, branch: string): Promise<void> {
    await this.request<void>(`/repos/${owner}/${repo}/git/refs/heads/${encodeRefPath(branch)}`, {
      method: "DELETE",
    });
  }

  async commitFiles(
    owner: string,
    repo: string,
    branch: string,
    message: string,
    changes: FileChange[],
    options: { maxFileBytes?: number } = {},
  ): Promise<{
    branch: string;
    commit_sha: string;
    parent_sha: string;
    files_changed: number;
    commit_url: string;
    patched_files?: PatchedFileSummary[];
  }> {
    const refData = await this.request<GitHubRefResponse>(
      `/repos/${owner}/${repo}/git/ref/heads/${encodeRefPath(branch)}`,
    );
    const parentCommitSha = refData.object.sha;

    const parentCommit = await this.request<GitHubCommitResponse>(
      `/repos/${owner}/${repo}/git/commits/${parentCommitSha}`,
    );

    const encoder = new TextEncoder();
    const patchedFiles: PatchedFileSummary[] = [];

    const treeItems: Array<{
      path: string;
      mode: FileMode;
      type: "blob";
      sha: string | null;
    }> = await Promise.all(
      changes.map(async (change) => {
        if (change.action === "delete") {
          return {
            path: change.path,
            mode: "100644" as const,
            type: "blob" as const,
            sha: null,
          };
        }

        if (change.action === "patch") {
          const existing = await this.getFile(owner, repo, change.path, parentCommitSha);
          if (
            change.expected_sha &&
            existing.sha.toLowerCase() !== change.expected_sha.toLowerCase()
          ) {
            throw new PatchError(
              `Expected blob SHA "${change.expected_sha}" for "${change.path}", but found "${existing.sha}" on branch "${branch}".`,
            );
          }

          const applied = applyFilePatch(existing.content, change);
          if (options.maxFileBytes !== undefined) {
            const resultBytes = encoder.encode(applied.content).byteLength;
            if (resultBytes > options.maxFileBytes) {
              throw new GuardError(
                `Patched file "${change.path}" exceeds size limit (${resultBytes} > max ${options.maxFileBytes} bytes).`,
              );
            }
          }

          const blob = await this.request<GitHubBlobResponse>(`/repos/${owner}/${repo}/git/blobs`, {
            method: "POST",
            body: JSON.stringify({
              content: applied.content,
              encoding: "utf-8",
            }),
          });
          patchedFiles.push({
            path: change.path,
            previous_sha: existing.sha,
            new_sha: blob.sha,
            strategy: applied.strategy,
            applied_count: applied.appliedCount,
          });
          return {
            path: change.path,
            mode: change.mode ?? ("100644" as const),
            type: "blob" as const,
            sha: blob.sha,
          };
        }

        const blob = await this.request<GitHubBlobResponse>(`/repos/${owner}/${repo}/git/blobs`, {
          method: "POST",
          body: JSON.stringify({
            content: change.content,
            encoding: "utf-8",
          }),
        });
        return {
          path: change.path,
          mode: change.mode ?? ("100644" as const),
          type: "blob" as const,
          sha: blob.sha,
        };
      }),
    );

    const newTree = await this.request<{ sha: string }>(`/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      body: JSON.stringify({
        base_tree: parentCommit.tree.sha,
        tree: treeItems,
      }),
    });

    const newCommit = await this.request<GitHubCommitResponse>(
      `/repos/${owner}/${repo}/git/commits`,
      {
        method: "POST",
        body: JSON.stringify({
          message,
          tree: newTree.sha,
          parents: [parentCommitSha],
        }),
      },
    );

    // force: false is hardcoded to prevent history rewrites.
    await this.request<GitHubRefResponse>(
      `/repos/${owner}/${repo}/git/refs/heads/${encodeRefPath(branch)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          sha: newCommit.sha,
          force: false,
        }),
      },
    );

    return {
      branch,
      commit_sha: newCommit.sha,
      parent_sha: parentCommitSha,
      files_changed: changes.length,
      commit_url: `https://github.com/${owner}/${repo}/commit/${newCommit.sha}`,
      ...(patchedFiles.length > 0 ? { patched_files: patchedFiles } : {}),
    };
  }

  async createPullRequest(
    owner: string,
    repo: string,
    params: {
      title: string;
      head: string;
      base?: string;
      body?: string;
      draft?: boolean;
    },
  ): Promise<{
    number: number;
    title: string;
    state: string;
    draft: boolean;
    url: string;
    head: string;
    base: string;
  }> {
    const base = params.base ?? (await this.getDefaultBranch(owner, repo));
    const pr = await this.request<GitHubPullRequestResponse>(`/repos/${owner}/${repo}/pulls`, {
      method: "POST",
      body: JSON.stringify({
        title: params.title,
        head: params.head,
        base,
        body: params.body ?? "",
        draft: params.draft ?? false,
      }),
    });

    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      url: pr.html_url,
      head: pr.head.ref,
      base: pr.base.ref,
    };
  }

  async getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<{
    number: number;
    title: string;
    state: string;
    draft: boolean;
    merged: boolean;
    url: string;
    head: string;
    head_sha: string;
    head_repo?: string;
    base: string;
  }> {
    const pr = await this.request<GitHubPullRequestResponse>(
      `/repos/${owner}/${repo}/pulls/${pullNumber}`,
    );
    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      merged: Boolean(pr.merged),
      url: pr.html_url,
      head: pr.head.ref,
      head_sha: pr.head.sha,
      ...(pr.head.repo?.full_name ? { head_repo: pr.head.repo.full_name } : {}),
      base: pr.base.ref,
    };
  }

  async mergePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    params: {
      mergeMethod?: MergeMethod;
      commitTitle?: string;
      commitMessage?: string;
      sha?: string;
    } = {},
  ): Promise<{
    pull_number: number;
    merged: boolean;
    sha: string;
    message: string;
    merge_method: MergeMethod;
  }> {
    const mergeMethod = params.mergeMethod ?? "merge";
    const result = await this.request<GitHubMergeResponse>(
      `/repos/${owner}/${repo}/pulls/${pullNumber}/merge`,
      {
        method: "PUT",
        body: JSON.stringify({
          merge_method: mergeMethod,
          ...(params.commitTitle ? { commit_title: params.commitTitle } : {}),
          ...(params.commitMessage !== undefined ? { commit_message: params.commitMessage } : {}),
          ...(params.sha ? { sha: params.sha } : {}),
        }),
      },
    );

    return {
      pull_number: pullNumber,
      merged: result.merged,
      sha: result.sha,
      message: result.message,
      merge_method: mergeMethod,
    };
  }

  async closePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<{
    number: number;
    title: string;
    state: string;
    url: string;
    head: string;
    base: string;
  }> {
    const pr = await this.request<GitHubPullRequestResponse>(
      `/repos/${owner}/${repo}/pulls/${pullNumber}`,
      {
        method: "PATCH",
        body: JSON.stringify({ state: "closed" }),
      },
    );
    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      url: pr.html_url,
      head: pr.head.ref,
      base: pr.base.ref,
    };
  }

  async listPullRequests(
    owner: string,
    repo: string,
    state: "open" | "closed" | "all" = "open",
  ): Promise<
    Array<{
      number: number;
      title: string;
      state: string;
      draft: boolean;
      url: string;
      head: string;
      base: string;
    }>
  > {
    const prs = await this.request<GitHubPullRequestResponse[]>(
      `/repos/${owner}/${repo}/pulls?state=${state}&per_page=30`,
    );
    return prs.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      url: pr.html_url,
      head: pr.head.ref,
      base: pr.base.ref,
    }));
  }

  async getPullRequestFiles(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<
    Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      changes: number;
      patch?: string;
    }>
  > {
    const files = await this.request<GitHubPullRequestFileResponse[]>(
      `/repos/${owner}/${repo}/pulls/${pullNumber}/files?per_page=100`,
    );
    return files.map((f) => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      changes: f.changes,
      ...(f.patch !== undefined ? { patch: f.patch } : {}),
    }));
  }

  async listIssues(
    owner: string,
    repo: string,
    params: { state?: "open" | "closed" | "all"; labels?: string } = {},
  ): Promise<
    Array<{
      number: number;
      title: string;
      state: string;
      labels: string[];
      url: string;
      updated_at: string;
    }>
  > {
    const query = new URLSearchParams({
      state: params.state ?? "open",
      per_page: "100",
    });
    if (params.labels?.trim()) {
      query.set("labels", params.labels.trim());
    }
    const items = await this.request<GitHubIssueResponse[]>(
      `/repos/${owner}/${repo}/issues?${query.toString()}`,
    );
    // GitHub's /issues endpoint also returns PRs; filter them out.
    return items
      .filter((item) => !item.pull_request)
      .slice(0, 30)
      .map((item) => ({
        number: item.number,
        title: item.title,
        state: item.state,
        labels: item.labels.map((l) => l.name ?? "").filter(Boolean),
        url: item.html_url,
        updated_at: item.updated_at,
      }));
  }

  async createIssue(
    owner: string,
    repo: string,
    params: { title: string; body?: string; labels?: string[] },
  ): Promise<{
    number: number;
    title: string;
    state: string;
    url: string;
  }> {
    const issue = await this.request<GitHubIssueResponse>(`/repos/${owner}/${repo}/issues`, {
      method: "POST",
      body: JSON.stringify({
        title: params.title,
        body: params.body ?? "",
        ...(params.labels && params.labels.length > 0 ? { labels: params.labels } : {}),
      }),
    });
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      url: issue.html_url,
    };
  }

  async addComment(
    owner: string,
    repo: string,
    issueOrPrNumber: number,
    body: string,
  ): Promise<{
    id: number;
    url: string;
    created_at: string;
  }> {
    const comment = await this.request<GitHubCommentResponse>(
      `/repos/${owner}/${repo}/issues/${issueOrPrNumber}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      },
    );
    return {
      id: comment.id,
      url: comment.html_url,
      created_at: comment.created_at,
    };
  }

  async listWorkflowRuns(
    owner: string,
    repo: string,
    params: { branch?: string; status?: string; event?: string; limit?: number } = {},
  ): Promise<{
    total_count: number;
    workflow_runs: Array<{
      id: number;
      name: string | null;
      display_title?: string;
      run_number: number;
      status: string | null;
      conclusion: string | null;
      event: string;
      head_branch: string | null;
      head_sha: string;
      url: string;
      created_at: string;
      updated_at: string;
    }>;
  }> {
    const perPage = Math.min(Math.max(params.limit ?? 10, 1), 30);
    const query = new URLSearchParams({ per_page: String(perPage) });
    if (params.branch) query.set("branch", params.branch);
    if (params.status) query.set("status", params.status);
    if (params.event) query.set("event", params.event);

    const data = await this.request<GitHubWorkflowRunsListResponse>(
      `/repos/${owner}/${repo}/actions/runs?${query.toString()}`,
    );

    return {
      total_count: data.total_count,
      workflow_runs: data.workflow_runs.map((run) => ({
        id: run.id,
        name: run.name,
        ...(run.display_title ? { display_title: run.display_title } : {}),
        run_number: run.run_number,
        status: run.status,
        conclusion: run.conclusion,
        event: run.event,
        head_branch: run.head_branch,
        head_sha: run.head_sha,
        url: run.html_url,
        created_at: run.created_at,
        updated_at: run.updated_at,
      })),
    };
  }

  async listWorkflowRunJobs(
    owner: string,
    repo: string,
    runId: number,
  ): Promise<{
    run_id: number;
    total_count: number;
    jobs: Array<{
      id: number;
      name: string;
      status: string;
      conclusion: string | null;
      started_at: string | null;
      completed_at: string | null;
      url: string | null;
      steps: Array<{
        name: string;
        number: number;
        status: string;
        conclusion: string | null;
      }>;
    }>;
  }> {
    const data = await this.request<GitHubWorkflowJobsListResponse>(
      `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`,
    );

    return {
      run_id: runId,
      total_count: data.total_count,
      jobs: data.jobs.map((job) => ({
        id: job.id,
        name: job.name,
        status: job.status,
        conclusion: job.conclusion,
        started_at: job.started_at,
        completed_at: job.completed_at,
        url: job.html_url,
        steps: (job.steps ?? []).map((step) => ({
          name: step.name,
          number: step.number,
          status: step.status,
          conclusion: step.conclusion,
        })),
      })),
    };
  }

  async getJobLogs(
    owner: string,
    repo: string,
    jobId: number,
    params: { tailLines?: number; maxBytes?: number } = {},
  ): Promise<{
    job_id: number;
    total_lines: number;
    returned_lines: number;
    truncated: boolean;
    logs: string;
  }> {
    const res = await this.requestRedirectedDownload(
      `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`,
    );
    const fullText = await res.text();
    const lines = fullText.split(/\r?\n/);
    const totalLines = lines.length;
    const tailLimit = Math.min(Math.max(params.tailLines ?? 200, 1), 2000);
    const maxBytes = Math.max(params.maxBytes ?? 131_072, 1024);

    let truncated = totalLines > tailLimit;
    const slicedLines = truncated ? lines.slice(totalLines - tailLimit) : lines;
    let logs = slicedLines.join("\n");

    const encoder = new TextEncoder();
    const encoded = encoder.encode(logs);
    if (encoded.byteLength > maxBytes) {
      truncated = true;
      logs = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(
        encoded.subarray(encoded.byteLength - maxBytes),
      );
    }

    return {
      job_id: jobId,
      total_lines: totalLines,
      returned_lines: logs ? logs.split("\n").length : 0,
      truncated,
      logs,
    };
  }

  async listArtifacts(
    owner: string,
    repo: string,
    params: { runId?: number; limit?: number } = {},
  ): Promise<{
    total_count: number;
    artifacts: Array<{
      id: number;
      name: string;
      size_in_bytes: number;
      expired: boolean;
      created_at: string | null;
      expires_at: string | null;
      workflow_run_id?: number;
    }>;
  }> {
    const perPage = Math.min(Math.max(params.limit ?? 30, 1), 100);
    const endpoint = params.runId
      ? `/repos/${owner}/${repo}/actions/runs/${params.runId}/artifacts?per_page=${perPage}`
      : `/repos/${owner}/${repo}/actions/artifacts?per_page=${perPage}`;

    const data = await this.request<GitHubArtifactsListResponse>(endpoint);
    return {
      total_count: data.total_count,
      artifacts: data.artifacts.map((item) => ({
        id: item.id,
        name: item.name,
        size_in_bytes: item.size_in_bytes,
        expired: item.expired,
        created_at: item.created_at,
        expires_at: item.expires_at,
        ...(item.workflow_run?.id ? { workflow_run_id: item.workflow_run.id } : {}),
      })),
    };
  }

  async getArtifactMetadata(
    owner: string,
    repo: string,
    artifactId: number,
  ): Promise<{
    id: number;
    name: string;
    size_in_bytes: number;
    expired: boolean;
    created_at: string | null;
    expires_at: string | null;
  }> {
    const item = await this.request<GitHubArtifactResponse>(
      `/repos/${owner}/${repo}/actions/artifacts/${artifactId}`,
    );
    return {
      id: item.id,
      name: item.name,
      size_in_bytes: item.size_in_bytes,
      expired: item.expired,
      created_at: item.created_at,
      expires_at: item.expires_at,
    };
  }

  async downloadArtifactArchive(
    owner: string,
    repo: string,
    artifactId: number,
  ): Promise<Uint8Array> {
    const res = await this.requestRedirectedDownload(
      `/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`,
    );
    return new Uint8Array(await res.arrayBuffer());
  }
}
