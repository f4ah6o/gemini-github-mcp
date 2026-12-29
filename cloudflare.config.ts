import { bindings, defineConfig } from "cf/config";

const customDomain = process.env.CUSTOM_DOMAIN?.trim() || undefined;
const publicOrigin =
  process.env.PUBLIC_ORIGIN?.trim() || (customDomain ? `https://${customDomain}` : undefined);
const oauthKvId = process.env.OAUTH_KV_ID?.trim() || undefined;

export default defineConfig({
  worker: {
    name: "gemini-github-mcp",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-01-01",
    compatibilityFlags: ["nodejs_compat"],
    ...(customDomain ? { domains: [customDomain] } : {}),
    env: {
      OAUTH_KV: bindings.kv(oauthKvId ? { id: oauthKvId } : undefined),
      ...(publicOrigin ? { PUBLIC_ORIGIN: bindings.text(publicOrigin) } : {}),
      ALLOWED_REPOS: bindings.text(process.env.ALLOWED_REPOS?.trim() || "f4ah6o/*"),
      ALLOW_PUBLIC_READ: bindings.text(process.env.ALLOW_PUBLIC_READ?.trim() || "true"),
      ALLOWED_BRANCH_PREFIX: bindings.text(process.env.ALLOWED_BRANCH_PREFIX?.trim() || "gemini/"),
      PROTECTED_BRANCHES: bindings.text(process.env.PROTECTED_BRANCHES?.trim() || "main,master"),
      MAX_FILES_PER_COMMIT: bindings.text(process.env.MAX_FILES_PER_COMMIT?.trim() || "20"),
      MAX_FILE_BYTES: bindings.text(process.env.MAX_FILE_BYTES?.trim() || "524288"),
      ACCESS_TOKEN_TTL_SECONDS: bindings.text(
        process.env.ACCESS_TOKEN_TTL_SECONDS?.trim() || "2592000",
      ),
      REFRESH_TOKEN_TTL_SECONDS: bindings.text(
        process.env.REFRESH_TOKEN_TTL_SECONDS?.trim() || "15552000",
      ),
    },
  },
});
