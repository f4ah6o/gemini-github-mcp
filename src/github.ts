import type { FileChange, FileMode } from "./types.js";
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

function encodeRefPath(ref: string): string {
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

export class GitHubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly getToken: () => Promise<string>;

  constructor(tokenOrProvider: string | (() => Promise<string>), fetchImpl?: typeof fetch) {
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

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.getToken();
    const res = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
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

    return (await res.json()) as T;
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
    const endpoint = params.org
      ? `/orgs/${encodeURIComponent(params.org)}/repos`
      : "/user/repos";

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
  ): Promise<{
    branch: string;
    commit_sha: string;
    parent_sha: string;
    files_changed: number;
    commit_url: string;
  }> {
    const refData = await this.request<GitHubRefResponse>(
      `/repos/${owner}/${repo}/git/ref/heads/${encodeRefPath(branch)}`,
    );
    const parentCommitSha = refData.object.sha;

    const parentCommit = await this.request<GitHubCommitResponse>(
      `/repos/${owner}/${repo}/git/commits/${parentCommitSha}`,
    );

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
}
