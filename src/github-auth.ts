import type { Env } from "./types.js";
import { APP_VERSION } from "./version.js";

const GITHUB_API_BASE = "https://api.github.com";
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

  if (appId && privateKey && installationId) {
    return { mode: "github_app" };
  }

  const missingAppVars: string[] = [];
  if (!appId) missingAppVars.push("GITHUB_APP_ID");
  if (!privateKey) missingAppVars.push("GITHUB_APP_PRIVATE_KEY");
  if (!installationId) missingAppVars.push("GITHUB_APP_INSTALLATION_ID");

  if (missingAppVars.length < 3 && !pat) {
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

export async function resolveGitHubAccessToken(
  env: Env,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const doFetch: typeof fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();

  if (appId && privateKey && installationId) {
    const cacheKey = `${INSTALLATION_TOKEN_CACHE_KEY}:${installationId}`;
    const cached = await env.OAUTH_KV.get(cacheKey);
    if (cached) {
      return cached;
    }

    const jwt = await createGitHubAppJwt(appId, privateKey);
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
      `Incomplete GitHub App configuration. Missing: ${status.missingAppVars.join(", ")}. Set all three GitHub App secrets or set GITHUB_TOKEN.`,
    );
  }

  const pat = env.GITHUB_TOKEN?.trim();
  if (pat) {
    return pat;
  }

  throw new Error(
    "GitHub credentials are not configured. Set either GITHUB_TOKEN or (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_INSTALLATION_ID).",
  );
}
