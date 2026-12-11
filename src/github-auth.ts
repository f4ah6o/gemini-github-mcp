import type { Env } from "./types.js";

const GITHUB_API_BASE = "https://api.github.com";
const INSTALLATION_TOKEN_CACHE_KEY = "github:app:installation_token";
const INSTALLATION_TOKEN_CACHE_TTL_SECONDS = 50 * 60; // GitHub tokens live 60 minutes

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
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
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
    const res = await fetchImpl(
      `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${jwt}`,
          "User-Agent": "gemini-github-mcp/0.2.0",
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

  const pat = env.GITHUB_TOKEN?.trim();
  if (pat) {
    return pat;
  }

  throw new Error(
    "GitHub credentials are not configured. Set either GITHUB_TOKEN or (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_INSTALLATION_ID).",
  );
}
