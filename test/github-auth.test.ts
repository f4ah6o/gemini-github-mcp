import { describe, expect, it } from "vitest";
import {
  createGitHubAppJwt,
  inspectGitHubAuthConfig,
  resolveGitHubAccessToken,
  resolvePublicReadToken,
} from "../src/github-auth.js";
import type { Env } from "../src/types.js";

function createMemoryKv(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

async function generateTestPkcs8Pem(): Promise<string> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const exported = (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer;
  const bytes = new Uint8Array(exported);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
}

describe("github-auth", () => {
  it("falls back to GITHUB_TOKEN when GitHub App credentials are absent", async () => {
    const { kv } = createMemoryKv();
    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_TOKEN: "github_pat_123",
      OWNER_CODE: "owner",
    };
    expect(inspectGitHubAuthConfig(env)).toEqual({ mode: "pat" });
    expect(await resolveGitHubAccessToken(env)).toBe("github_pat_123");
  });

  it("reports missing variables when GitHub App credentials are only partially configured", async () => {
    const { kv } = createMemoryKv();
    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_APP_ID: "12345",
      OWNER_CODE: "owner",
    };
    expect(inspectGitHubAuthConfig(env)).toEqual({
      mode: "partial_github_app",
      missingAppVars: ["GITHUB_APP_PRIVATE_KEY"],
    });
    await expect(resolveGitHubAccessToken(env)).rejects.toThrow("GITHUB_APP_PRIVATE_KEY");
  });

  it("mints and caches GitHub App installation token using RS256 JWT", async () => {
    const { kv } = createMemoryKv();
    const pem = await generateTestPkcs8Pem();
    const jwt = await createGitHubAppJwt("12345", pem, 1700000000);
    expect(jwt.split(".")).toHaveLength(3);

    let fetchCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      fetchCount++;
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe("https://api.github.com/app/installations/99999/access_tokens");
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toMatch(
        /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
      );
      return new Response(JSON.stringify({ token: "ghs_installation_token_abc" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    };

    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: pem,
      GITHUB_APP_INSTALLATION_ID: "99999",
      GITHUB_TOKEN: "fallback_should_not_be_used",
      OWNER_CODE: "owner",
    };

    expect(inspectGitHubAuthConfig(env)).toEqual({ mode: "github_app" });
    const first = await resolveGitHubAccessToken(env, mockFetch);
    const second = await resolveGitHubAccessToken(env, mockFetch);
    expect(first).toBe("ghs_installation_token_abc");
    expect(second).toBe("ghs_installation_token_abc");
    expect(fetchCount).toBe(1);
  });

  it("auto-resolves installation IDs per owner across personal account and orgs", async () => {
    const { kv } = createMemoryKv();
    const pem = await generateTestPkcs8Pem();

    let listCalls = 0;
    const tokenCalls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.github.com/app/installations?per_page=100&page=1") {
        listCalls++;
        expect(init?.method).toBe("GET");
        return new Response(
          JSON.stringify([
            { id: 1001, account: { login: "f4ah6o" } },
            { id: 2002, account: { login: "My-Org" } },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/app/installations/1001/access_tokens") {
        tokenCalls.push("1001");
        return new Response(JSON.stringify({ token: "ghs_personal_token" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.github.com/app/installations/2002/access_tokens") {
        tokenCalls.push("2002");
        return new Response(JSON.stringify({ token: "ghs_org_token" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const env: Env = {
      OAUTH_KV: kv,
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: pem,
      OWNER_CODE: "owner",
    };

    expect(inspectGitHubAuthConfig(env)).toEqual({ mode: "github_app" });

    // First call resolves installations and caches all owners
    expect(await resolveGitHubAccessToken(env, mockFetch, "my-org")).toBe("ghs_org_token");
    // Second call for personal account reuses cached installation ID without re-listing
    expect(await resolveGitHubAccessToken(env, mockFetch, "f4ah6o")).toBe("ghs_personal_token");
    // Repeated call reuses cached token
    expect(await resolveGitHubAccessToken(env, mockFetch, "MY-ORG")).toBe("ghs_org_token");

    expect(listCalls).toBe(1);
    expect(tokenCalls).toEqual(["2002", "1001"]);

    // Uninstalled org fails with a clear error
    await expect(resolveGitHubAccessToken(env, mockFetch, "other-org")).rejects.toThrow(
      'GitHub App is not installed on "other-org"',
    );
  });

  it("rejects PKCS#1 RSA private keys with a helpful conversion message", async () => {
    await expect(
      createGitHubAppJwt(
        "12345",
        "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----",
      ),
    ).rejects.toThrow("PKCS#8");
  });

  it("resolves optional GITHUB_PUBLIC_READ_TOKEN independently from primary credentials", () => {
    const { kv } = createMemoryKv();
    expect(
      resolvePublicReadToken({
        OAUTH_KV: kv,
        GITHUB_TOKEN: "ghp_primary",
        OWNER_CODE: "owner",
      }),
    ).toBeUndefined();

    expect(
      resolvePublicReadToken({
        OAUTH_KV: kv,
        GITHUB_TOKEN: "ghp_primary",
        GITHUB_PUBLIC_READ_TOKEN: "  github_pat_public_only  ",
        OWNER_CODE: "owner",
      }),
    ).toBe("github_pat_public_only");
  });
});
