import type { FileChange } from "./types.js";

const GITHUB_API_BASE = "https://api.github.com";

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
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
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

  constructor(
    private readonly token: string,
    fetchImpl?: typeof fetch,
  ) {
    if (!token) {
      throw new Error("GITHUB_TOKEN is not configured.");
    }
    this.fetchImpl = fetchImpl ?? fetch;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "User-Agent": "gemini-github-mcp/0.1.0",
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

    return (await res.json()) as T;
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
      mode: "100644";
      type: "blob";
      sha: string | null;
    }> = [];

    for (const change of changes) {
      if (change.action === "delete") {
        treeItems.push({
          path: change.path,
          mode: "100644",
          type: "blob",
          sha: null,
        });
      } else {
        const blob = await this.request<GitHubBlobResponse>(`/repos/${owner}/${repo}/git/blobs`, {
          method: "POST",
          body: JSON.stringify({
            content: change.content,
            encoding: "utf-8",
          }),
        });
        treeItems.push({
          path: change.path,
          mode: "100644",
          type: "blob",
          sha: blob.sha,
        });
      }
    }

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
}
