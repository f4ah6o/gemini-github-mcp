import type { Context, Hono } from "hono";
import type {
  Env,
  OAuthAuthCodeRecord,
  OAuthClientRecord,
  OAuthPendingAuthRecord,
  OAuthRefreshRecord,
  OAuthTokenRecord,
} from "./types.js";

const DEFAULT_ACCESS_TTL = 30 * 24 * 60 * 60; // 30 days
const DEFAULT_REFRESH_TTL = 180 * 24 * 60 * 60; // 180 days
const AUTH_CODE_TTL = 10 * 60; // 10 minutes
const PENDING_AUTH_TTL = 10 * 60; // 10 minutes
const MAX_OWNER_CODE_ATTEMPTS = 5;

const KEY_PREFIX = {
  client: "oauth:client:",
  pending: "oauth:pending:",
  code: "oauth:code:",
  access: "oauth:access:",
  refresh: "oauth:refresh:",
} as const;

function parseTtl(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 60 ? parsed : fallback;
}

function isAllowedRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolvePublicOrigin(c: Context<{ Bindings: Env }>): string {
  const configured = c.env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  return new URL(c.req.url).origin;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < hashA.length; i++) {
    diff |= (hashA[i] ?? 0) ^ (hashB[i] ?? 0);
  }
  return diff === 0;
}

async function verifyPkceS256(codeVerifier: string, expectedChallenge: string): Promise<boolean> {
  if (!codeVerifier || !expectedChallenge) return false;
  const computed = toBase64Url(await sha256Bytes(codeVerifier));
  return timingSafeStringEqual(computed, expectedChallenge);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderApprovalHtml(params: {
  pendingId: string;
  csrfToken: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  errorMessage?: string;
}): string {
  const errorBlock = params.errorMessage
    ? `<p style="color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;padding:10px 12px;border-radius:6px;margin:0 0 16px;">${escapeHtml(params.errorMessage)}</p>`
    : "";

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize gemini-github-mcp</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:48px auto;padding:0 16px;color:#111827;line-height:1.5;">
  <h1 style="font-size:1.25rem;margin-bottom:8px;">gemini-github-mcp 接続承認</h1>
  <p style="color:#4b5563;font-size:0.92rem;margin-top:0;">
    クライアント <strong>${escapeHtml(params.clientName)}</strong> が GitHub MCP サーバーへのアクセスを要求しています。
  </p>
  <dl style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:12px;font-size:0.85rem;">
    <dt style="font-weight:600;">Redirect URI</dt>
    <dd style="margin:0 0 8px;word-break:break-all;color:#374151;">${escapeHtml(params.redirectUri)}</dd>
    <dt style="font-weight:600;">Scope</dt>
    <dd style="margin:0;color:#374151;">${escapeHtml(params.scope || "github:write")}</dd>
  </dl>
  ${errorBlock}
  <form method="POST" action="/oauth/authorize" style="margin-top:16px;">
    <input type="hidden" name="pending_id" value="${escapeHtml(params.pendingId)}" />
    <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
    <label for="owner_code" style="display:block;font-weight:600;margin-bottom:6px;">Owner Code</label>
    <input
      id="owner_code"
      name="owner_code"
      type="password"
      required
      autocomplete="off"
      autofocus
      style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d1d5db;border-radius:6px;font-size:1rem;margin-bottom:14px;"
    />
    <button
      type="submit"
      style="width:100%;padding:10px 16px;background:#111827;color:#fff;border:none;border-radius:6px;font-size:0.95rem;font-weight:600;cursor:pointer;"
    >
      承認して接続する
    </button>
  </form>
</body>
</html>`;
}

async function parseTokenBody(c: Context<{ Bindings: Env }>): Promise<Record<string, string>> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = (await c.req.json()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const text = await c.req.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export function buildWwwAuthenticateHeader(c: Context<{ Bindings: Env }>): string {
  const origin = resolvePublicOrigin(c);
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

export async function verifyBearerToken(
  c: Context<{ Bindings: Env }>,
): Promise<OAuthTokenRecord | null> {
  const authHeader = c.req.header("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  if (!token) return null;

  const raw = await c.env.OAUTH_KV.get(`${KEY_PREFIX.access}${token}`);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as OAuthTokenRecord;
  } catch {
    return null;
  }
}

export function registerOAuthRoutes(app: Hono<{ Bindings: Env }>): void {
  const protectedResourceHandler = (c: Context<{ Bindings: Env }>) => {
    const origin = resolvePublicOrigin(c);
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["github:write"],
    });
  };

  app.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceHandler);

  app.get("/.well-known/oauth-authorization-server", (c) => {
    const origin = resolvePublicOrigin(c);
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: ["github:write"],
    });
  });

  app.post("/oauth/register", async (c) => {
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try {
      body = (await c.req.json()) as { redirect_uris?: unknown; client_name?: unknown };
    } catch {
      return c.json(
        { error: "invalid_client_metadata", error_description: "Invalid JSON body" },
        400,
      );
    }

    if (
      !Array.isArray(body.redirect_uris) ||
      body.redirect_uris.length === 0 ||
      !body.redirect_uris.every((u) => typeof u === "string" && isAllowedRedirectUri(u))
    ) {
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description:
            "redirect_uris must be a non-empty array of https:// URLs (or http://localhost)",
        },
        400,
      );
    }

    const clientId = `mcp_${randomToken(18)}`;
    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim()
        : "MCP Client";

    const record: OAuthClientRecord = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: body.redirect_uris as string[],
      created_at: Math.floor(Date.now() / 1000),
    };

    await c.env.OAUTH_KV.put(`${KEY_PREFIX.client}${clientId}`, JSON.stringify(record));

    return c.json(
      {
        client_id: record.client_id,
        client_name: record.client_name,
        redirect_uris: record.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  });

  app.get("/oauth/authorize", async (c) => {
    const clientId = c.req.query("client_id") ?? "";
    const redirectUri = c.req.query("redirect_uri") ?? "";
    const responseType = c.req.query("response_type") ?? "";
    const codeChallenge = c.req.query("code_challenge") ?? "";
    const codeChallengeMethod = c.req.query("code_challenge_method") ?? "S256";
    const state = c.req.query("state") ?? "";
    const scope = c.req.query("scope") ?? "github:write";

    if (responseType !== "code") {
      return c.text("Unsupported response_type. Expected 'code'.", 400);
    }
    if (codeChallengeMethod !== "S256" || !codeChallenge) {
      return c.text("PKCE with code_challenge_method=S256 is required.", 400);
    }

    const clientRaw = await c.env.OAUTH_KV.get(`${KEY_PREFIX.client}${clientId}`);
    if (!clientRaw) {
      return c.text("Unknown client_id.", 400);
    }
    const client = JSON.parse(clientRaw) as OAuthClientRecord;
    if (!client.redirect_uris.includes(redirectUri)) {
      return c.text("redirect_uri is not registered for this client.", 400);
    }

    const pendingId = randomToken(24);
    const csrfToken = randomToken(24);
    const pending: OAuthPendingAuthRecord = {
      csrf_token: csrfToken,
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope,
      created_at: Math.floor(Date.now() / 1000),
      attempts: 0,
    };

    await c.env.OAUTH_KV.put(`${KEY_PREFIX.pending}${pendingId}`, JSON.stringify(pending), {
      expirationTtl: PENDING_AUTH_TTL,
    });

    return c.html(
      renderApprovalHtml({
        pendingId,
        csrfToken,
        clientName: client.client_name,
        redirectUri,
        scope,
      }),
    );
  });

  app.post("/oauth/authorize", async (c) => {
    const form = await c.req.parseBody();
    const pendingId = typeof form.pending_id === "string" ? form.pending_id : "";
    const csrfToken = typeof form.csrf_token === "string" ? form.csrf_token : "";
    const ownerCode = typeof form.owner_code === "string" ? form.owner_code.trim() : "";

    const pendingRaw = await c.env.OAUTH_KV.get(`${KEY_PREFIX.pending}${pendingId}`);
    if (!pendingRaw) {
      return c.text("Authorization session expired. Please restart from Gemini.", 400);
    }
    const pending = JSON.parse(pendingRaw) as OAuthPendingAuthRecord;

    if (!(await timingSafeStringEqual(csrfToken, pending.csrf_token))) {
      return c.text("Invalid CSRF token. Please reload the authorization page.", 400);
    }

    if (!c.env.OWNER_CODE) {
      return c.text("OWNER_CODE secret is not configured on this Worker.", 500);
    }

    const isOwnerValid = await timingSafeStringEqual(ownerCode, c.env.OWNER_CODE);
    if (!isOwnerValid) {
      const nextAttempts = (pending.attempts ?? 0) + 1;
      if (nextAttempts >= MAX_OWNER_CODE_ATTEMPTS) {
        await c.env.OAUTH_KV.delete(`${KEY_PREFIX.pending}${pendingId}`);
        return c.text(
          "Too many invalid Owner Code attempts. Authorization session invalidated; please restart from Gemini.",
          429,
        );
      }

      await c.env.OAUTH_KV.put(
        `${KEY_PREFIX.pending}${pendingId}`,
        JSON.stringify({ ...pending, attempts: nextAttempts }),
        { expirationTtl: PENDING_AUTH_TTL },
      );

      const clientRaw = await c.env.OAUTH_KV.get(`${KEY_PREFIX.client}${pending.client_id}`);
      const clientName = clientRaw
        ? ((JSON.parse(clientRaw) as OAuthClientRecord).client_name ?? "MCP Client")
        : "MCP Client";

      return c.html(
        renderApprovalHtml({
          pendingId,
          csrfToken: pending.csrf_token,
          clientName,
          redirectUri: pending.redirect_uri,
          scope: pending.scope,
          errorMessage: `Owner Code が一致しません。もう一度入力してください（残り ${MAX_OWNER_CODE_ATTEMPTS - nextAttempts} 回）。`,
        }),
        403,
      );
    }

    await c.env.OAUTH_KV.delete(`${KEY_PREFIX.pending}${pendingId}`);

    const authCode = randomToken(32);
    const codeRecord: OAuthAuthCodeRecord = {
      client_id: pending.client_id,
      redirect_uri: pending.redirect_uri,
      code_challenge: pending.code_challenge,
      code_challenge_method: "S256",
      scope: pending.scope,
      created_at: Math.floor(Date.now() / 1000),
    };

    await c.env.OAUTH_KV.put(`${KEY_PREFIX.code}${authCode}`, JSON.stringify(codeRecord), {
      expirationTtl: AUTH_CODE_TTL,
    });

    const redirectUrl = new URL(pending.redirect_uri);
    redirectUrl.searchParams.set("code", authCode);
    if (pending.state) {
      redirectUrl.searchParams.set("state", pending.state);
    }
    return c.redirect(redirectUrl.toString(), 302);
  });

  app.post("/oauth/token", async (c) => {
    const body = await parseTokenBody(c);
    const grantType = body.grant_type ?? "";
    const accessTtl = parseTtl(c.env.ACCESS_TOKEN_TTL_SECONDS, DEFAULT_ACCESS_TTL);
    const refreshTtl = parseTtl(c.env.REFRESH_TOKEN_TTL_SECONDS, DEFAULT_REFRESH_TTL);

    if (grantType === "authorization_code") {
      const code = body.code ?? "";
      const redirectUri = body.redirect_uri ?? "";
      const clientId = body.client_id ?? "";
      const codeVerifier = body.code_verifier ?? "";

      const raw = await c.env.OAUTH_KV.get(`${KEY_PREFIX.code}${code}`);
      if (!raw) {
        return c.json(
          { error: "invalid_grant", error_description: "Invalid or expired code" },
          400,
        );
      }
      // One-time use
      await c.env.OAUTH_KV.delete(`${KEY_PREFIX.code}${code}`);

      const codeRecord = JSON.parse(raw) as OAuthAuthCodeRecord;
      if (!clientId || codeRecord.client_id !== clientId) {
        return c.json({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
      }
      if (!redirectUri || codeRecord.redirect_uri !== redirectUri) {
        return c.json({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
      }
      if (!(await verifyPkceS256(codeVerifier, codeRecord.code_challenge))) {
        return c.json(
          { error: "invalid_grant", error_description: "PKCE verification failed" },
          400,
        );
      }

      const accessToken = randomToken(32);
      const refreshToken = randomToken(32);
      const now = Math.floor(Date.now() / 1000);

      const tokenRecord: OAuthTokenRecord = {
        client_id: codeRecord.client_id,
        scope: codeRecord.scope,
        issued_at: now,
      };
      const refreshRecord: OAuthRefreshRecord = {
        client_id: codeRecord.client_id,
        scope: codeRecord.scope,
        issued_at: now,
      };

      await Promise.all([
        c.env.OAUTH_KV.put(`${KEY_PREFIX.access}${accessToken}`, JSON.stringify(tokenRecord), {
          expirationTtl: accessTtl,
        }),
        c.env.OAUTH_KV.put(`${KEY_PREFIX.refresh}${refreshToken}`, JSON.stringify(refreshRecord), {
          expirationTtl: refreshTtl,
        }),
      ]);

      return c.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: accessTtl,
        refresh_token: refreshToken,
        scope: codeRecord.scope,
      });
    }

    if (grantType === "refresh_token") {
      const refreshToken = body.refresh_token ?? "";
      const clientId = body.client_id ?? "";

      const raw = await c.env.OAUTH_KV.get(`${KEY_PREFIX.refresh}${refreshToken}`);
      if (!raw) {
        return c.json(
          { error: "invalid_grant", error_description: "Invalid or expired refresh_token" },
          400,
        );
      }
      const refreshRecord = JSON.parse(raw) as OAuthRefreshRecord;
      if (clientId && refreshRecord.client_id !== clientId) {
        return c.json({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
      }

      // Non-rotating refresh token: keep the same refresh_token and extend its TTL.
      const accessToken = randomToken(32);
      const now = Math.floor(Date.now() / 1000);
      const tokenRecord: OAuthTokenRecord = {
        client_id: refreshRecord.client_id,
        scope: refreshRecord.scope,
        issued_at: now,
      };

      await Promise.all([
        c.env.OAUTH_KV.put(`${KEY_PREFIX.access}${accessToken}`, JSON.stringify(tokenRecord), {
          expirationTtl: accessTtl,
        }),
        c.env.OAUTH_KV.put(`${KEY_PREFIX.refresh}${refreshToken}`, JSON.stringify(refreshRecord), {
          expirationTtl: refreshTtl,
        }),
      ]);

      return c.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: accessTtl,
        refresh_token: refreshToken,
        scope: refreshRecord.scope,
      });
    }

    return c.json({ error: "unsupported_grant_type" }, 400);
  });
}
