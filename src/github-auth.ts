import type { Env } from "./types.js";
import { APP_VERSION } from "./version.js";

const GITHUB_API_BASE = "https://api.github.com";
const INSTALLATION_ID_CACHE_KEY = "github:app:installation_id";
const INSTALLATION_ID_CACHE_TTL_SECONDS = 60 * 60; // 60 minutes
const INSTALLATION_TOKEN_CACHE_KEY = "github:app:installation_token";
const INSTALLATION_TOKEN_CACHE_TTL_SECONDS = 50 * 60; // GitHub tokens live 60 minutes

export interface GitHubAuthStatus {
  mode: "github_app" | "pat" | "partial_github_app" | "unconfigured";
  missingAppVars?: string[];
}

export function inspectGitHubAuthConfig(env: Env): GitHubAuthStatus {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
  const pat = env.GITHUB_TOKEN?.trim();

  if (appId && privateKey) {
    return { mode: "github_app" };
  }

  const missingAppVars: string[] = [];
  if (!appId) missingAppVars.push("GITHUB_APP_ID");
  if (!privateKey) missingAppVars.push("GITHUB_APP_PRIVATE_KEY");

  const hasAnyAppVar = Boolean(appId || privateKey || installationId);
  if (hasAnyAppVar && !pat) {
    return { mode: "partial_github_app", missingAppVars };
  }

  if (pat) {
    return { mode: "pat" };
  }

  return { mode: "unconfigured" };
}

function toBase64UrlBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toBase64UrlJson(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  return toBase64UrlBytes(bytes);
}

function pemToPkcs8Der(pem: string): ArrayBuffer {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  if (normalized.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "GITHUB_APP_PRIVATE_KEY must be in PKCS#8 PEM format (BEGIN PRIVATE KEY). Convert with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in key.pem -out key-pkcs8.pem",
    );
  }
  const base64 = normalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!base64) {
    throw new Error("GITHUB_APP_PRIVATE_KEY is empty or invalid PEM.");
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Der(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const header = toBase64UrlJson({ alg: "RS256", typ: "JWT" });
  const payload = toBase64UrlJson({
    iat: nowSeconds - 60,
    exp: nowSeconds + 9 * 60,
    iss: appId,
  });

  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${toBase64UrlBytes(new Uint8Array(signature))}`;
}

interface GitHubInstallationItem {
  id: number;
  account?: {
    login?: string;
  } | null;
}

async function listAppInstallations(
  jwt: string,
  doFetch: typeof fetch,
): Promise<GitHubInstallationItem[]> {
  const installations: GitHubInstallationItem[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await doFetch(`${GITHUB_API_BASE}/app/installations?per_page=100&page=${page}`, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "User-Agent": `gemini-github-mcp/${APP_VERSION}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      throw new Error(`Failed to list GitHub App installations (${res.status}): ${detail}`);
    }

    const batch = (await res.json()) as GitHubInstallationItem[];
    installations.push(...batch);
    if (batch.length < 100) {
      break;
    }
  }
  return installations;
}

async function resolveInstallationId(
  env: Env,
  jwt: string,
  doFetch: typeof fetch,
  owner?: string,
): Promise<string> {
  const normalizedOwner = owner?.trim().toLowerCase();
  const configuredInstallationId = env.GITHUB_APP_INSTALLATION_ID?.trim();

  if (!normalizedOwner) {
    if (configuredInstallationId) {
      return configuredInstallationId;
    }
    const installations = await listAppInstallations(jwt, doFetch);
    if (installations.length === 1 && installations[0]?.id) {
      return String(installations[0].id);
    }
    throw new Error(
      "Multiple or no GitHub App installations found. Set GITHUB_APP_INSTALLATION_ID as a default or specify an owner/org.",
    );
  }

  const cacheKey = `${INSTALLATION_ID_CACHE_KEY}:${normalizedOwner}`;
  const cachedId = await env.OAUTH_KV.get(cacheKey);
  if (cachedId) {
    return cachedId;
  }

  const installations = await listAppInstallations(jwt, doFetch);
  let matchedId: string | undefined;
  for (const inst of installations) {
    const login = inst.account?.login?.trim().toLowerCase();
    if (!login || !inst.id) continue;
    const idStr = String(inst.id);
    await env.OAUTH_KV.put(`${INSTALLATION_ID_CACHE_KEY}:${login}`, idStr, {
      expirationTtl: INSTALLATION_ID_CACHE_TTL_SECONDS,
    });
    if (login === normalizedOwner) {
      matchedId = idStr;
    }
  }

  if (matchedId) {
    return matchedId;
  }

  throw new Error(
    `GitHub App is not installed on "${owner}". Install the GitHub App on "${owner}" and retry.`,
  );
}

export function resolvePublicReadToken(env: Env): string | undefined {
  const token = env.GITHUB_PUBLIC_READ_TOKEN?.trim();
  return token || undefined;
}

export async function resolveGitHubAccessToken(
  env: Env,
  fetchImpl?: typeof fetch,
  owner?: string,
): Promise<string> {
  const doFetch: typeof fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();

  if (appId && privateKey) {
    const normalizedOwner = owner?.trim().toLowerCase();
    let installationId: string | undefined;

    if (normalizedOwner) {
      installationId =
        (await env.OAUTH_KV.get(`${INSTALLATION_ID_CACHE_KEY}:${normalizedOwner}`)) ?? undefined;
    } else {
      installationId = env.GITHUB_APP_INSTALLATION_ID?.trim() || undefined;
    }

    if (installationId) {
      const cachedToken = await env.OAUTH_KV.get(
        `${INSTALLATION_TOKEN_CACHE_KEY}:${installationId}`,
      );
      if (cachedToken) {
        return cachedToken;
      }
    }

    const jwt = await createGitHubAppJwt(appId, privateKey);
    if (!installationId) {
      installationId = await resolveInstallationId(env, jwt, doFetch, owner);
      const cachedToken = await env.OAUTH_KV.get(
        `${INSTALLATION_TOKEN_CACHE_KEY}:${installationId}`,
      );
      if (cachedToken) {
        return cachedToken;
      }
    }

    const cacheKey = `${INSTALLATION_TOKEN_CACHE_KEY}:${installationId}`;
    const res = await doFetch(
      `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${jwt}`,
          "User-Agent": `gemini-github-mcp/${APP_VERSION}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      throw new Error(`Failed to mint GitHub App installation token (${res.status}): ${detail}`);
    }

    const data = (await res.json()) as { token?: string };
    if (!data.token) {
      throw new Error("GitHub App access_tokens response did not contain a token.");
    }

    await env.OAUTH_KV.put(cacheKey, data.token, {
      expirationTtl: INSTALLATION_TOKEN_CACHE_TTL_SECONDS,
    });
    return data.token;
  }

  const status = inspectGitHubAuthConfig(env);
  if (status.mode === "partial_github_app" && status.missingAppVars) {
    throw new Error(
      `Incomplete GitHub App configuration. Missing: ${status.missingAppVars.join(", ")}. Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY or set GITHUB_TOKEN.`,
    );
  }

  const pat = env.GITHUB_TOKEN?.trim();
  if (pat) {
    return pat;
  }

  throw new Error(
    "GitHub credentials are not configured. Set either GITHUB_TOKEN or (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY).",
  );
}
