export interface Env {
  OAUTH_KV: KVNamespace;
  /** Fine-grained PAT (fallback when GitHub App secrets are not configured) */
  GITHUB_TOKEN?: string;
  /** GitHub App credentials (preferred when GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are configured) */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Optional default installation ID (auto-resolved per repo/org owner when omitted or targeting another owner) */
  GITHUB_APP_INSTALLATION_ID?: string;
  /** Optional zero-scope PAT for public repository read-only access outside ALLOWED_REPOS (falls back to unauthenticated requests when omitted) */
  GITHUB_PUBLIC_READ_TOKEN?: string;
  /** Optional GitHub Webhook HMAC-SHA256 secret for POST /webhooks/github */
  GITHUB_WEBHOOK_SECRET?: string;
  OWNER_CODE: string;
  PUBLIC_ORIGIN?: string;
  ALLOWED_REPOS?: string;
  /** Allow read-only access to public repositories outside ALLOWED_REPOS (default: "true") */
  ALLOW_PUBLIC_READ?: string;
  ALLOWED_BRANCH_PREFIX?: string;
  PROTECTED_BRANCHES?: string;
  MAX_FILES_PER_COMMIT?: string;
  MAX_FILE_BYTES?: string;
  ACCESS_TOKEN_TTL_SECONDS?: string;
  REFRESH_TOKEN_TTL_SECONDS?: string;
}

export interface GuardConfig {
  allowedRepos: string[];
  allowPublicRead: boolean;
  allowedBranchPrefix: string;
  protectedBranches: Set<string>;
  maxFilesPerCommit: number;
  maxFileBytes: number;
}

export type FileMode = "100644" | "100755";

export interface PatchEdit {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
}

export interface PatchFileChange {
  path: string;
  action: "patch";
  edits?: PatchEdit[];
  unified_diff?: string;
  expected_sha?: string;
  mode?: FileMode;
}

export type FileChange =
  | {
      path: string;
      action: "upsert";
      content: string;
      mode?: FileMode;
    }
  | PatchFileChange
  | {
      path: string;
      action: "delete";
    };

export interface PatchedFileSummary {
  path: string;
  previous_sha: string;
  new_sha: string;
  strategy: "edits" | "unified_diff";
  applied_count: number;
}

export interface OAuthClientRecord {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  created_at: number;
}

export interface OAuthPendingAuthRecord {
  csrf_token: string;
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  code_challenge_method: "S256";
  scope: string;
  created_at: number;
  attempts?: number;
}

export interface OAuthAuthCodeRecord {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  scope: string;
  created_at: number;
}

export interface OAuthTokenRecord {
  client_id: string;
  scope: string;
  issued_at: number;
}

export interface OAuthRefreshRecord {
  client_id: string;
  scope: string;
  issued_at: number;
}

export type McpEventSubscriptionMode = "webhook" | "poll";

export interface McpEventFilter {
  repo?: string;
  branch?: string;
  workflow?: string;
  conclusion?: string;
}

export interface McpEventRecord {
  id: string;
  type: string;
  source: "github";
  repo: string;
  deliveryId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface McpEventSubscriptionRecord {
  subscriptionId: string;
  clientId: string;
  mode: McpEventSubscriptionMode;
  eventTypes: string[];
  filter?: McpEventFilter;
  webhookUrl?: string;
  webhookSecret?: string;
  createdAt: string;
  expiresAt: string;
}
