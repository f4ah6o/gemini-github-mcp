import type { Hono } from "hono";
import { assertAllowedRepo, isAllowedRepo, parseGuardConfig } from "./guard.js";
import type {
  Env,
  McpEventFilter,
  McpEventRecord,
  McpEventSubscriptionMode,
  McpEventSubscriptionRecord,
} from "./types.js";

export const MCP_EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export const SUPPORTED_EVENT_TYPES = [
  "github.workflow_run.requested",
  "github.workflow_run.in_progress",
  "github.workflow_run.completed",
  "github.check_run.completed",
  "github.check_suite.completed",
  "github.pull_request.opened",
  "github.pull_request.synchronize",
  "github.pull_request.closed",
  "github.push",
] as const;

const KV_EVENT_LOG_KEY = "mcp:events:log";
const KV_SUBSCRIPTIONS_KEY = "mcp:events:subscriptions";

const MAX_EVENT_LOG_SIZE = 100;
const EVENT_LOG_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_SUBSCRIPTIONS_PER_CLIENT = 20;
const MIN_SUBSCRIPTION_TTL_SECONDS = 60;
const DEFAULT_SUBSCRIPTION_TTL_SECONDS = 24 * 60 * 60;
const MAX_SUBSCRIPTION_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_POLL_LIMIT = 20;
const MAX_POLL_LIMIT = 100;

const MCP_EVENTS_METHODS = new Set([
  "events/subscribe",
  "events/unsubscribe",
  "events/list",
  "events/poll",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

function randomTokenHex(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function computeHmacSha256Hex(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return bytesToHex(new Uint8Array(signature));
}

async function timingSafeHexEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a.toLowerCase())),
    crypto.subtle.digest("SHA-256", encoder.encode(b.toLowerCase())),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0 && a.length === b.length;
}

export async function verifyHmacSha256Signature(
  secret: string,
  body: string,
  signatureHeader: string | undefined,
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(trimmed);
  const providedHex = match?.[1];
  if (!providedHex) return false;
  const expectedHex = await computeHmacSha256Hex(secret, body);
  return timingSafeHexEqual(providedHex, expectedHex);
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "0.0.0.0" ||
    lower === "::1" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 unique local / link-local
  if (lower.includes(":")) {
    if (
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe80:") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:192.168.") ||
      lower.startsWith("::ffff:169.254.")
    ) {
      return true;
    }
    return false;
  }

  // IPv4 literal checks
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

export function assertSafeWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid webhook URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Webhook URL must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Webhook URL must not contain embedded credentials.");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("Webhook URL must not target localhost or private network addresses.");
  }
  return parsed.toString();
}

export function matchesEventType(eventType: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  for (const pattern of patterns) {
    if (pattern === "*" || pattern === eventType) {
      return true;
    }
    if (pattern.endsWith(".*")) {
      const prefix = pattern.slice(0, -1);
      if (eventType.startsWith(prefix)) {
        return true;
      }
    }
  }
  return false;
}

export function matchesEventFilter(event: McpEventRecord, filter?: McpEventFilter): boolean {
  if (!filter) return true;
  if (filter.repo && event.repo.toLowerCase() !== filter.repo.toLowerCase()) {
    return false;
  }
  if (filter.branch) {
    const branch = asString(event.data.head_branch) ?? asString(event.data.branch);
    if (branch !== filter.branch) return false;
  }
  if (filter.workflow) {
    const workflowName = asString(event.data.name);
    if (workflowName !== filter.workflow) return false;
  }
  if (filter.conclusion) {
    const conclusion = asString(event.data.conclusion);
    if (conclusion !== filter.conclusion) return false;
  }
  return true;
}

export function normalizeGitHubWebhookEvent(
  githubEvent: string,
  deliveryId: string,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): { repo: string | null; event: McpEventRecord | null } {
  const repository = isRecord(payload.repository) ? payload.repository : undefined;
  const repo = asString(repository?.full_name)?.trim() ?? null;
  if (!repo) {
    return { repo: null, event: null };
  }

  const action = asString(payload.action)?.trim();
  const type = action ? `github.${githubEvent}.${action}` : `github.${githubEvent}`;
  const timestamp = new Date(nowMs).toISOString();
  const id = `${String(nowMs).padStart(13, "0")}-${deliveryId}`;
  const sender = isRecord(payload.sender) ? asString(payload.sender.login) : undefined;

  let data: Record<string, unknown>;

  if (githubEvent === "workflow_run" && isRecord(payload.workflow_run)) {
    const run = payload.workflow_run;
    const actor = isRecord(run.actor) ? asString(run.actor.login) : sender;
    data = {
      action,
      run_id: asNumber(run.id),
      workflow_id: asNumber(run.workflow_id),
      name: asString(run.name),
      status: asString(run.status),
      conclusion: asString(run.conclusion) ?? null,
      head_branch: asString(run.head_branch),
      head_sha: asString(run.head_sha),
      event: asString(run.event),
      run_number: asNumber(run.run_number),
      html_url: asString(run.html_url),
      actor,
    };
  } else if (githubEvent === "check_run" && isRecord(payload.check_run)) {
    const checkRun = payload.check_run;
    const suite = isRecord(checkRun.check_suite) ? checkRun.check_suite : undefined;
    data = {
      action,
      check_run_id: asNumber(checkRun.id),
      name: asString(checkRun.name),
      status: asString(checkRun.status),
      conclusion: asString(checkRun.conclusion) ?? null,
      head_branch: asString(suite?.head_branch),
      head_sha: asString(checkRun.head_sha),
      html_url: asString(checkRun.html_url),
      details_url: asString(checkRun.details_url),
    };
  } else if (githubEvent === "check_suite" && isRecord(payload.check_suite)) {
    const suite = payload.check_suite;
    data = {
      action,
      check_suite_id: asNumber(suite.id),
      status: asString(suite.status),
      conclusion: asString(suite.conclusion) ?? null,
      head_branch: asString(suite.head_branch),
      head_sha: asString(suite.head_sha),
    };
  } else if (githubEvent === "pull_request" && isRecord(payload.pull_request)) {
    const pr = payload.pull_request;
    const head = isRecord(pr.head) ? pr.head : undefined;
    const base = isRecord(pr.base) ? pr.base : undefined;
    data = {
      action,
      number: asNumber(pr.number) ?? asNumber(payload.number),
      title: asString(pr.title),
      state: asString(pr.state),
      draft: asBoolean(pr.draft),
      merged: asBoolean(pr.merged),
      head_branch: asString(head?.ref),
      head_sha: asString(head?.sha),
      base_branch: asString(base?.ref),
      html_url: asString(pr.html_url),
      sender,
    };
  } else if (githubEvent === "push") {
    const ref = asString(payload.ref);
    const branch = ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
    const commits = Array.isArray(payload.commits) ? payload.commits.length : 0;
    const pusher = isRecord(payload.pusher) ? asString(payload.pusher.name) : sender;
    data = {
      ref,
      branch,
      head_branch: branch,
      before: asString(payload.before),
      after: asString(payload.after),
      commits_count: commits,
      compare: asString(payload.compare),
      pusher,
    };
  } else {
    data = {
      ...(action ? { action } : {}),
      ...(sender ? { sender } : {}),
    };
  }

  return {
    repo,
    event: {
      id,
      type,
      source: "github",
      repo,
      deliveryId,
      timestamp,
      data,
    },
  };
}

async function loadEventLog(kv: KVNamespace): Promise<McpEventRecord[]> {
  const raw = await kv.get(KV_EVENT_LOG_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as McpEventRecord[]) : [];
  } catch {
    return [];
  }
}

async function appendEventLog(kv: KVNamespace, event: McpEventRecord): Promise<boolean> {
  const existing = await loadEventLog(kv);
  if (existing.some((item) => item.deliveryId === event.deliveryId)) {
    return false;
  }
  const next = [...existing, event].slice(-MAX_EVENT_LOG_SIZE);
  await kv.put(KV_EVENT_LOG_KEY, JSON.stringify(next), {
    expirationTtl: EVENT_LOG_TTL_SECONDS,
  });
  return true;
}

async function loadActiveSubscriptions(
  kv: KVNamespace,
  nowMs = Date.now(),
): Promise<McpEventSubscriptionRecord[]> {
  const raw = await kv.get(KV_SUBSCRIPTIONS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as McpEventSubscriptionRecord[]).filter((sub) => {
      const expiresMs = Date.parse(sub.expiresAt);
      return Number.isFinite(expiresMs) && expiresMs > nowMs;
    });
  } catch {
    return [];
  }
}

async function saveSubscriptions(
  kv: KVNamespace,
  subscriptions: McpEventSubscriptionRecord[],
): Promise<void> {
  await kv.put(KV_SUBSCRIPTIONS_KEY, JSON.stringify(subscriptions), {
    expirationTtl: MAX_SUBSCRIPTION_TTL_SECONDS,
  });
}

export function getMcpEventsCapability(): Record<string, unknown> {
  return {
    modes: ["webhook", "poll"],
    eventTypes: [...SUPPORTED_EVENT_TYPES],
  };
}

export async function injectEventsCapabilityIntoInitializeResponse(
  res: Response,
): Promise<Response> {
  const contentType = res.headers.get("content-type") ?? "";
  if (!res.ok || !contentType.includes("application/json")) {
    return res;
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    return res;
  }

  if (!isRecord(parsed) || !isRecord(parsed.result)) {
    return new Response(JSON.stringify(parsed), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  const capabilities = isRecord(parsed.result.capabilities) ? { ...parsed.result.capabilities } : {};
  const extensions = isRecord(capabilities.extensions) ? { ...capabilities.extensions } : {};
  extensions[MCP_EVENTS_EXTENSION_ID] = getMcpEventsCapability();
  capabilities.extensions = extensions;

  const updated = {
    ...parsed,
    result: {
      ...parsed.result,
      capabilities,
    },
  };

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(updated), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function isMcpEventsMethod(method: unknown): method is string {
  return typeof method === "string" && MCP_EVENTS_METHODS.has(method);
}

function jsonRpcOk(id: string | number | null, result: Record<string, unknown>) {
  return {
    jsonrpc: "2.0" as const,
    id,
    result,
  };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return {
    jsonrpc: "2.0" as const,
    id,
    error: {
      code,
      message,
    },
  };
}

function parseFilterInput(
  raw: unknown,
  env: Env,
): McpEventFilter | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new Error("filter must be an object.");
  }

  const guardConfig = parseGuardConfig(env);
  const filter: McpEventFilter = {};

  if (raw.repo !== undefined) {
    const repoStr = asString(raw.repo)?.trim();
    if (!repoStr) throw new Error("filter.repo must be a non-empty string.");
    const parsedRepo = assertAllowedRepo(repoStr, guardConfig);
    filter.repo = `${parsedRepo.owner}/${parsedRepo.name}`;
  }
  if (raw.branch !== undefined) {
    const branchStr = asString(raw.branch)?.trim();
    if (!branchStr) throw new Error("filter.branch must be a non-empty string.");
    filter.branch = branchStr;
  }
  if (raw.workflow !== undefined) {
    const workflowStr = asString(raw.workflow)?.trim();
    if (!workflowStr) throw new Error("filter.workflow must be a non-empty string.");
    filter.workflow = workflowStr;
  }
  if (raw.conclusion !== undefined) {
    const conclusionStr = asString(raw.conclusion)?.trim();
    if (!conclusionStr) throw new Error("filter.conclusion must be a non-empty string.");
    filter.conclusion = conclusionStr;
  }

  return Object.keys(filter).length > 0 ? filter : undefined;
}

function parseEventTypesInput(raw: unknown): string[] {
  if (raw === undefined || raw === null) {
    return ["*"];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("eventTypes must be a non-empty array of strings.");
  }
  const normalized: string[] = [];
  for (const item of raw) {
    const val = asString(item)?.trim();
    if (!val) {
      throw new Error("eventTypes must contain only non-empty strings.");
    }
    normalized.push(val);
  }
  return normalized;
}

function toPublicSubscription(sub: McpEventSubscriptionRecord) {
  return {
    subscriptionId: sub.subscriptionId,
    mode: sub.mode,
    eventTypes: sub.eventTypes,
    ...(sub.filter ? { filter: sub.filter } : {}),
    ...(sub.webhookUrl ? { webhookUrl: sub.webhookUrl } : {}),
    createdAt: sub.createdAt,
    expiresAt: sub.expiresAt,
  };
}

export async function handleMcpEventsRpc(
  rpc: { id?: string | number | null; method: string; params?: unknown },
  ctx: { env: Env; clientId: string },
): Promise<Record<string, unknown>> {
  const id = rpc.id ?? null;
  const params = isRecord(rpc.params) ? rpc.params : {};
  const guardConfig = parseGuardConfig(ctx.env);

  try {
    if (rpc.method === "events/subscribe") {
      const rawWebhook = isRecord(params.webhook) ? params.webhook : undefined;
      const rawMode = asString(params.mode)?.trim();
      const mode: McpEventSubscriptionMode =
        rawMode === "webhook" || rawMode === "poll"
          ? rawMode
          : rawWebhook || asString(params.webhookUrl)
            ? "webhook"
            : "poll";

      if (rawMode && rawMode !== "webhook" && rawMode !== "poll") {
        return jsonRpcError(
          id,
          -32602,
          `Unsupported events mode "${rawMode}". Supported modes: webhook, poll.`,
        );
      }

      const eventTypes = parseEventTypesInput(params.eventTypes);
      const filter = parseFilterInput(params.filter, ctx.env);

      let webhookUrl: string | undefined;
      let webhookSecret: string | undefined;
      let generatedSecret: string | undefined;

      if (mode === "webhook") {
        const candidateUrl = asString(rawWebhook?.url) ?? asString(params.webhookUrl);
        if (!candidateUrl) {
          return jsonRpcError(id, -32602, "webhook.url is required when mode is \"webhook\".");
        }
        webhookUrl = assertSafeWebhookUrl(candidateUrl);
        const suppliedSecret = asString(rawWebhook?.secret)?.trim();
        if (suppliedSecret) {
          if (suppliedSecret.length < 16) {
            return jsonRpcError(
              id,
              -32602,
              "webhook.secret must be at least 16 characters when supplied.",
            );
          }
          webhookSecret = suppliedSecret;
        } else {
          generatedSecret = `whsec_${randomTokenHex(24)}`;
          webhookSecret = generatedSecret;
        }
      }

      const rawTtl = asNumber(params.ttlSeconds);
      const ttlSeconds = rawTtl
        ? Math.min(
            MAX_SUBSCRIPTION_TTL_SECONDS,
            Math.max(MIN_SUBSCRIPTION_TTL_SECONDS, Math.floor(rawTtl)),
          )
        : DEFAULT_SUBSCRIPTION_TTL_SECONDS;

      const existing = await loadActiveSubscriptions(ctx.env.OAUTH_KV);
      const clientSubCount = existing.filter((s) => s.clientId === ctx.clientId).length;
      if (clientSubCount >= MAX_SUBSCRIPTIONS_PER_CLIENT) {
        return jsonRpcError(
          id,
          -32000,
          `Subscription limit reached (max ${MAX_SUBSCRIPTIONS_PER_CLIENT} active subscriptions per client).`,
        );
      }

      const nowMs = Date.now();
      const subscription: McpEventSubscriptionRecord = {
        subscriptionId: `sub_${randomTokenHex(16)}`,
        clientId: ctx.clientId,
        mode,
        eventTypes,
        ...(filter ? { filter } : {}),
        ...(webhookUrl ? { webhookUrl } : {}),
        ...(webhookSecret ? { webhookSecret } : {}),
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      };

      await saveSubscriptions(ctx.env.OAUTH_KV, [...existing, subscription]);

      const log = await loadEventLog(ctx.env.OAUTH_KV);
      const latestCursor = log.length > 0 ? log[log.length - 1]?.id ?? null : null;

      return jsonRpcOk(id, {
        ...toPublicSubscription(subscription),
        cursor: latestCursor,
        ...(generatedSecret ? { secret: generatedSecret } : {}),
      });
    }

    if (rpc.method === "events/unsubscribe") {
      const subscriptionId = asString(params.subscriptionId)?.trim();
      if (!subscriptionId) {
        return jsonRpcError(id, -32602, "subscriptionId is required.");
      }

      const existing = await loadActiveSubscriptions(ctx.env.OAUTH_KV);
      const targetIndex = existing.findIndex(
        (s) => s.subscriptionId === subscriptionId && s.clientId === ctx.clientId,
      );
      if (targetIndex === -1) {
        return jsonRpcError(id, -32602, `Subscription "${subscriptionId}" not found.`);
      }

      const next = existing.filter((_, idx) => idx !== targetIndex);
      await saveSubscriptions(ctx.env.OAUTH_KV, next);

      return jsonRpcOk(id, {
        subscriptionId,
        unsubscribed: true,
      });
    }

    if (rpc.method === "events/list") {
      const existing = await loadActiveSubscriptions(ctx.env.OAUTH_KV);
      const owned = existing
        .filter((s) => s.clientId === ctx.clientId)
        .map((s) => toPublicSubscription(s));
      return jsonRpcOk(id, {
        subscriptions: owned,
      });
    }

    if (rpc.method === "events/poll") {
      const subscriptionId = asString(params.subscriptionId)?.trim();
      const cursor = asString(params.cursor)?.trim();
      const rawLimit = asNumber(params.limit);
      const limit = rawLimit
        ? Math.min(MAX_POLL_LIMIT, Math.max(1, Math.floor(rawLimit)))
        : DEFAULT_POLL_LIMIT;

      let eventTypes: string[] = ["*"];
      let filter: McpEventFilter | undefined;

      if (subscriptionId) {
        const subs = await loadActiveSubscriptions(ctx.env.OAUTH_KV);
        const sub = subs.find(
          (s) => s.subscriptionId === subscriptionId && s.clientId === ctx.clientId,
        );
        if (!sub) {
          return jsonRpcError(id, -32602, `Subscription "${subscriptionId}" not found.`);
        }
        eventTypes = sub.eventTypes;
        filter = sub.filter;
      } else {
        eventTypes = parseEventTypesInput(params.eventTypes);
        filter = parseFilterInput(params.filter, ctx.env);
      }

      const log = await loadEventLog(ctx.env.OAUTH_KV);
      const matched = log.filter((event) => {
        if (cursor && event.id <= cursor) return false;
        if (!isAllowedRepo(event.repo, guardConfig)) return false;
        if (!matchesEventType(event.type, eventTypes)) return false;
        return matchesEventFilter(event, filter);
      });

      const page = matched.slice(0, limit);
      const hasMore = matched.length > limit;
      const lastInPage = page[page.length - 1];
      const nextCursor = lastInPage?.id ?? cursor ?? null;

      return jsonRpcOk(id, {
        events: page,
        nextCursor,
        hasMore,
      });
    }

    return jsonRpcError(id, -32601, `Method "${rpc.method}" not found.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return jsonRpcError(id, -32602, message);
  }
}

async function deliverWebhookEvent(
  subscription: McpEventSubscriptionRecord,
  event: McpEventRecord,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (!subscription.webhookUrl) return;
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/events/deliver",
    params: {
      subscriptionId: subscription.subscriptionId,
      event,
    },
  });

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-mcp-event-id": event.id,
    "x-mcp-event-type": event.type,
    "x-mcp-subscription-id": subscription.subscriptionId,
  };

  if (subscription.webhookSecret) {
    const sig = await computeHmacSha256Hex(subscription.webhookSecret, payload);
    headers["x-mcp-signature-256"] = `sha256=${sig}`;
  }

  const res = await fetchImpl(subscription.webhookUrl, {
    method: "POST",
    headers,
    body: payload,
  });

  if (!res.ok) {
    throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
  }
}

export function registerGitHubWebhookRoute(
  app: Hono<{ Bindings: Env }>,
  fetchImpl: typeof fetch = fetch,
): void {
  app.post("/webhooks/github", async (c) => {
    const webhookSecret = c.env.GITHUB_WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
      return c.json(
        {
          error: "webhook_not_configured",
          message: "GITHUB_WEBHOOK_SECRET is not configured on this Worker.",
        },
        503,
      );
    }

    const rawBody = await c.req.text();
    const signatureHeader = c.req.header("x-hub-signature-256");
    const validSignature = await verifyHmacSha256Signature(webhookSecret, rawBody, signatureHeader);
    if (!validSignature) {
      return c.json(
        {
          error: "invalid_signature",
          message: "Missing or invalid X-Hub-Signature-256 header.",
        },
        401,
      );
    }

    const githubEvent = c.req.header("x-github-event")?.trim();
    if (!githubEvent) {
      return c.json(
        {
          error: "missing_event_header",
          message: "X-GitHub-Event header is required.",
        },
        400,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json(
        {
          error: "invalid_json",
          message: "Webhook payload must be valid JSON.",
        },
        400,
      );
    }

    if (!isRecord(payload)) {
      return c.json(
        {
          error: "invalid_payload",
          message: "Webhook payload must be a JSON object.",
        },
        400,
      );
    }

    if (githubEvent === "ping") {
      return c.json({
        ok: true,
        event: "ping",
        zen: asString(payload.zen) ?? null,
      });
    }

    const deliveryId = c.req.header("x-github-delivery")?.trim() || crypto.randomUUID();
    const { repo, event } = normalizeGitHubWebhookEvent(githubEvent, deliveryId, payload);
    const guardConfig = parseGuardConfig(c.env);

    if (!repo || !event || !isAllowedRepo(repo, guardConfig)) {
      return c.json(
        {
          error: "repo_not_allowed",
          message: repo
            ? `Repository "${repo}" is not permitted by ALLOWED_REPOS.`
            : "Webhook payload is missing repository.full_name.",
        },
        403,
      );
    }

    const recorded = await appendEventLog(c.env.OAUTH_KV, event);
    if (!recorded) {
      return c.json({
        accepted: true,
        duplicate: true,
        event_id: event.id,
        event_type: event.type,
        repo: event.repo,
        delivered_count: 0,
        failed_count: 0,
      });
    }

    const subscriptions = await loadActiveSubscriptions(c.env.OAUTH_KV);
    const matchingWebhooks = subscriptions.filter(
      (sub) =>
        sub.mode === "webhook" &&
        Boolean(sub.webhookUrl) &&
        matchesEventType(event.type, sub.eventTypes) &&
        matchesEventFilter(event, sub.filter),
    );

    const outcomes = await Promise.allSettled(
      matchingWebhooks.map((sub) => deliverWebhookEvent(sub, event, fetchImpl)),
    );

    let deliveredCount = 0;
    let failedCount = 0;
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") {
        deliveredCount++;
      } else {
        failedCount++;
      }
    }

    return c.json({
      accepted: true,
      event_id: event.id,
      event_type: event.type,
      repo: event.repo,
      delivered_count: deliveredCount,
      failed_count: failedCount,
    });
  });
}
