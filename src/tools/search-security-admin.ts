import { z } from "zod";
import { encodeRefPath } from "../github.js";
import { GuardError, assertAllowedRepo, assertSafeBranchName } from "../guard.js";
import { type ToolContext, errResult, okJson, resolveReadTarget } from "./helpers.js";

interface SearchCodeApi {
  total_count: number;
  incomplete_results: boolean;
  items: Array<{
    name: string;
    path: string;
    sha: string;
    html_url: string;
    repository?: { full_name?: string };
  }>;
}

interface SearchIssuesApi {
  total_count: number;
  incomplete_results: boolean;
  items: Array<{
    number: number;
    title: string;
    state: string;
    html_url: string;
    pull_request?: unknown;
    user?: { login?: string } | null;
    labels?: Array<{ name?: string }>;
    updated_at: string;
  }>;
}

interface BranchProtectionApi {
  url?: string;
  required_status_checks?: {
    strict?: boolean;
    contexts?: string[];
  } | null;
  enforce_admins?: { enabled?: boolean } | null;
  required_pull_request_reviews?: {
    required_approving_review_count?: number;
    dismiss_stale_reviews?: boolean;
    require_code_owner_reviews?: boolean;
  } | null;
  allow_force_pushes?: { enabled?: boolean } | null;
  allow_deletions?: { enabled?: boolean } | null;
}

interface RulesetApi {
  id: number;
  name: string;
  target: string;
  enforcement: string;
  source_type?: string;
  updated_at?: string;
}

interface WebhookApi {
  id: number;
  name: string;
  active: boolean;
  events: string[];
  config: {
    url?: string;
    content_type?: string;
    insecure_ssl?: string;
  };
  created_at: string;
  updated_at: string;
}

interface DependabotAlertApi {
  number: number;
  state: string;
  dependency?: {
    package?: { ecosystem?: string; name?: string };
    manifest_path?: string;
  };
  security_advisory?: {
    ghsa_id?: string;
    cve_id?: string | null;
    severity?: string;
    summary?: string;
  };
  html_url: string;
  created_at: string;
  updated_at: string;
}

interface CodeScanningAlertApi {
  number: number;
  state: string;
  rule?: {
    id?: string;
    severity?: string;
    security_severity_level?: string;
    description?: string;
  };
  tool?: { name?: string };
  most_recent_instance?: {
    ref?: string;
    location?: { path?: string; start_line?: number };
  };
  html_url: string;
  created_at: string;
  updated_at: string;
}

interface SecretScanningAlertApi {
  number: number;
  state: string;
  secret_type?: string;
  secret_type_display_name?: string;
  resolution?: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
}

interface PagesApi {
  url?: string;
  status?: string | null;
  cname?: string | null;
  custom_404?: boolean;
  html_url?: string;
  build_type?: string;
  source?: { branch?: string; path?: string };
  public?: boolean;
  https_enforced?: boolean;
}

interface CollaboratorApi {
  login: string;
  id: number;
  role_name?: string;
  permissions?: {
    admin?: boolean;
    maintain?: boolean;
    push?: boolean;
    triage?: boolean;
    pull?: boolean;
  };
  html_url: string;
}

function assertHttpsWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GuardError(`Invalid webhook URL: "${rawUrl}".`);
  }
  if (parsed.protocol !== "https:") {
    throw new GuardError("Webhook URL must use https://.");
  }
  return parsed.toString();
}

export function registerSearchSecurityAdminTools({
  server,
  github,
  publicGithub,
  guardConfig,
}: ToolContext): void {
  const readCtx = { github, publicGithub, guardConfig };

  server.tool(
    "github_search_code",
    "Search code inside a GitHub repository (automatically scoped to repo:owner/name; public repos outside ALLOWED_REPOS require GITHUB_PUBLIC_READ_TOKEN).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      query: z.string().min(1).describe('Code search terms (e.g. "assertAllowedRepo language:ts")'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum results to return (default: 20)"),
    },
    async ({ repo, query, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 20, 1), 100);
        const scopedQuery = `${query.trim()} repo:${owner}/${name}`;
        const params = new URLSearchParams({
          q: scopedQuery,
          per_page: String(perPage),
        });
        const data = await client.apiRequest<SearchCodeApi>(
          `/search/code?${params.toString()}`,
          {},
          owner,
        );
        return okJson({
          total_count: data.total_count,
          incomplete_results: data.incomplete_results,
          items: data.items.map((item) => ({
            name: item.name,
            path: item.path,
            sha: item.sha,
            url: item.html_url,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_search_issues",
    "Search issues and pull requests inside a GitHub repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      query: z.string().min(1).describe('Search terms (e.g. "is:pr is:open biome")'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum results to return (default: 20)"),
    },
    async ({ repo, query, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 20, 1), 100);
        const scopedQuery = `${query.trim()} repo:${owner}/${name}`;
        const params = new URLSearchParams({
          q: scopedQuery,
          per_page: String(perPage),
        });
        const data = await client.apiRequest<SearchIssuesApi>(
          `/search/issues?${params.toString()}`,
          {},
          owner,
        );
        return okJson({
          total_count: data.total_count,
          incomplete_results: data.incomplete_results,
          items: data.items.map((item) => ({
            number: item.number,
            title: item.title,
            state: item.state,
            is_pull_request: Boolean(item.pull_request),
            author: item.user?.login ?? null,
            labels: (item.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
            url: item.html_url,
            updated_at: item.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_branch_protection",
    "Get branch protection rules for a branch in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      branch: z.string().min(1).describe('Branch name (e.g. "main")'),
    },
    async ({ repo, branch }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeBranch = assertSafeBranchName(branch);
        const data = await github.apiRequest<BranchProtectionApi>(
          `/repos/${owner}/${name}/branches/${encodeRefPath(safeBranch)}/protection`,
        );
        return okJson({
          repo: `${owner}/${name}`,
          branch: safeBranch,
          required_status_checks: data.required_status_checks ?? null,
          enforce_admins: Boolean(data.enforce_admins?.enabled),
          required_pull_request_reviews: data.required_pull_request_reviews ?? null,
          allow_force_pushes: Boolean(data.allow_force_pushes?.enabled),
          allow_deletions: Boolean(data.allow_deletions?.enabled),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_rulesets",
    "List repository rulesets configured in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum rulesets to return (default: 30)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const items = await github.apiRequest<RulesetApi[]>(
          `/repos/${owner}/${name}/rulesets?per_page=${perPage}`,
        );
        return okJson({
          count: items.length,
          rulesets: items.map((r) => ({
            id: r.id,
            name: r.name,
            target: r.target,
            enforcement: r.enforcement,
            source_type: r.source_type ?? null,
            updated_at: r.updated_at ?? null,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_webhooks",
    "List webhooks configured in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum webhooks to return (default: 30)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const hooks = await github.apiRequest<WebhookApi[]>(
          `/repos/${owner}/${name}/hooks?per_page=${perPage}`,
        );
        return okJson({
          count: hooks.length,
          webhooks: hooks.map((h) => ({
            id: h.id,
            active: h.active,
            events: h.events,
            url: h.config.url ?? null,
            content_type: h.config.content_type ?? null,
            updated_at: h.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_create_webhook",
    "Create an HTTPS webhook on an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      url: z.string().min(1).describe("Webhook destination URL (must use https://)"),
      events: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe('Webhook event names (default: ["push"])'),
      content_type: z
        .enum(["json", "form"])
        .optional()
        .describe('Payload content type (default: "json")'),
      secret: z.string().min(1).optional().describe("Optional webhook signing secret"),
      active: z.boolean().optional().describe("Whether the webhook is active (default: true)"),
    },
    async ({ repo, url, events, content_type, secret, active }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeUrl = assertHttpsWebhookUrl(url);
        const created = await github.apiRequest<WebhookApi>(`/repos/${owner}/${name}/hooks`, {
          method: "POST",
          body: JSON.stringify({
            name: "web",
            active: active ?? true,
            events: events ?? ["push"],
            config: {
              url: safeUrl,
              content_type: content_type ?? "json",
              insecure_ssl: "0",
              ...(secret ? { secret } : {}),
            },
          }),
        });
        return okJson({
          id: created.id,
          active: created.active,
          events: created.events,
          url: created.config.url ?? safeUrl,
          content_type: created.config.content_type ?? content_type ?? "json",
          created_at: created.created_at,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_delete_webhook",
    "Delete a webhook by ID in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      hook_id: z.number().int().min(1).describe("Webhook ID to delete"),
    },
    async ({ repo, hook_id }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        await github.apiRequest<void>(`/repos/${owner}/${name}/hooks/${hook_id}`, {
          method: "DELETE",
        });
        return okJson({ repo: `${owner}/${name}`, hook_id, deleted: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_dependabot_alerts",
    "List Dependabot security alerts in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      state: z
        .enum(["auto_dismissed", "dismissed", "fixed", "open"])
        .optional()
        .describe("Alert state filter (default: open)"),
      severity: z
        .enum(["low", "medium", "high", "critical"])
        .optional()
        .describe("Optional severity filter"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum alerts to return (default: 30)"),
    },
    async ({ repo, state, severity, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const query = new URLSearchParams({
          state: state ?? "open",
          per_page: String(perPage),
        });
        if (severity) query.set("severity", severity);
        const alerts = await github.apiRequest<DependabotAlertApi[]>(
          `/repos/${owner}/${name}/dependabot/alerts?${query.toString()}`,
        );
        return okJson({
          count: alerts.length,
          alerts: alerts.map((a) => ({
            number: a.number,
            state: a.state,
            ecosystem: a.dependency?.package?.ecosystem ?? null,
            package: a.dependency?.package?.name ?? null,
            manifest_path: a.dependency?.manifest_path ?? null,
            ghsa_id: a.security_advisory?.ghsa_id ?? null,
            cve_id: a.security_advisory?.cve_id ?? null,
            severity: a.security_advisory?.severity ?? null,
            summary: a.security_advisory?.summary ?? null,
            url: a.html_url,
            updated_at: a.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_code_scanning_alerts",
    "List code scanning alerts in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      state: z
        .enum(["open", "closed", "dismissed", "fixed"])
        .optional()
        .describe("Alert state filter (default: open)"),
      ref: z.string().min(1).optional().describe("Optional Git ref filter"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum alerts to return (default: 30)"),
    },
    async ({ repo, state, ref, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const query = new URLSearchParams({
          state: state ?? "open",
          per_page: String(perPage),
        });
        if (ref?.trim()) query.set("ref", assertSafeBranchName(ref));
        const alerts = await github.apiRequest<CodeScanningAlertApi[]>(
          `/repos/${owner}/${name}/code-scanning/alerts?${query.toString()}`,
        );
        return okJson({
          count: alerts.length,
          alerts: alerts.map((a) => ({
            number: a.number,
            state: a.state,
            rule_id: a.rule?.id ?? null,
            severity: a.rule?.security_severity_level ?? a.rule?.severity ?? null,
            description: a.rule?.description ?? null,
            tool: a.tool?.name ?? null,
            path: a.most_recent_instance?.location?.path ?? null,
            line: a.most_recent_instance?.location?.start_line ?? null,
            url: a.html_url,
            updated_at: a.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_secret_scanning_alerts",
    "List secret scanning alert metadata in an allowed repository (secret values are omitted).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      state: z.enum(["open", "resolved"]).optional().describe("Alert state filter (default: open)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum alerts to return (default: 30)"),
    },
    async ({ repo, state, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const query = new URLSearchParams({
          state: state ?? "open",
          per_page: String(perPage),
        });
        const alerts = await github.apiRequest<SecretScanningAlertApi[]>(
          `/repos/${owner}/${name}/secret-scanning/alerts?${query.toString()}`,
        );
        return okJson({
          count: alerts.length,
          alerts: alerts.map((a) => ({
            number: a.number,
            state: a.state,
            secret_type: a.secret_type ?? null,
            secret_type_display_name: a.secret_type_display_name ?? null,
            resolution: a.resolution ?? null,
            url: a.html_url,
            created_at: a.created_at,
            updated_at: a.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_get_pages",
    "Get GitHub Pages configuration and status for an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
    },
    async ({ repo }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const pages = await github.apiRequest<PagesApi>(`/repos/${owner}/${name}/pages`);
        return okJson({
          repo: `${owner}/${name}`,
          status: pages.status ?? null,
          html_url: pages.html_url ?? null,
          cname: pages.cname ?? null,
          build_type: pages.build_type ?? null,
          source: pages.source ?? null,
          public: pages.public ?? null,
          https_enforced: pages.https_enforced ?? null,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_collaborators",
    "List collaborators and their permission levels for an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      affiliation: z
        .enum(["outside", "direct", "all"])
        .optional()
        .describe("Affiliation filter (default: all)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum collaborators to return (default: 30)"),
    },
    async ({ repo, affiliation, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const query = new URLSearchParams({
          affiliation: affiliation ?? "all",
          per_page: String(perPage),
        });
        const items = await github.apiRequest<CollaboratorApi[]>(
          `/repos/${owner}/${name}/collaborators?${query.toString()}`,
        );
        return okJson({
          count: items.length,
          collaborators: items.map((c) => ({
            login: c.login,
            role_name: c.role_name ?? null,
            permissions: c.permissions ?? null,
            url: c.html_url,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );
}
