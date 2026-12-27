import { describe, expect, it } from "vitest";
import {
  GuardError,
  assertAllowedRepo,
  assertReadableRepo,
  assertValidFileChanges,
  assertValidRepoName,
  assertWritableBranch,
  hasAllowedOwnerRule,
  parseGuardConfig,
} from "../src/guard.js";
import type { Env } from "../src/types.js";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    OAUTH_KV: {} as KVNamespace,
    GITHUB_TOKEN: "ghp_test",
    OWNER_CODE: "secret-code",
    ALLOWED_REPOS: "f4ah6o/*,gpui-mbt/demo",
    ALLOWED_BRANCH_PREFIX: "gemini/",
    PROTECTED_BRANCHES: "main,master,release",
    MAX_FILES_PER_COMMIT: "3",
    MAX_FILE_BYTES: "100",
    ...overrides,
  };
}

describe("guard", () => {
  it("validates single repository names", () => {
    expect(assertValidRepoName("my-new.repo_1")).toBe("my-new.repo_1");
    expect(() => assertValidRepoName("")).toThrow(GuardError);
    expect(() => assertValidRepoName(".")).toThrow(GuardError);
    expect(() => assertValidRepoName("..")).toThrow(GuardError);
    expect(() => assertValidRepoName("owner/repo")).toThrow(GuardError);
  });

  it("allows matching wildcard and exact repos", () => {
    const cfg = parseGuardConfig(makeEnv());
    expect(assertAllowedRepo("f4ah6o/quack.mbt", cfg)).toEqual({
      owner: "f4ah6o",
      name: "quack.mbt",
    });
    expect(assertAllowedRepo("gpui-mbt/demo", cfg)).toEqual({
      owner: "gpui-mbt",
      name: "demo",
    });
  });

  it("rejects disallowed or unconfigured repos (fail-closed)", () => {
    const cfg = parseGuardConfig(makeEnv());
    expect(() => assertAllowedRepo("other/repo", cfg)).toThrow(GuardError);
    expect(() => assertAllowedRepo("invalid-repo", cfg)).toThrow(GuardError);

    const emptyCfg = parseGuardConfig(makeEnv({ ALLOWED_REPOS: "" }));
    expect(() => assertAllowedRepo("f4ah6o/quack.mbt", emptyCfg)).toThrow(GuardError);
  });

  it("allows public reads outside ALLOWED_REPOS by default and respects ALLOW_PUBLIC_READ=false", () => {
    const defaultCfg = parseGuardConfig(makeEnv());
    expect(defaultCfg.allowPublicRead).toBe(true);
    expect(assertReadableRepo("f4ah6o/demo", defaultCfg)).toEqual({
      owner: "f4ah6o",
      name: "demo",
      allowed: true,
    });
    expect(assertReadableRepo("google-research/papervizagent", defaultCfg)).toEqual({
      owner: "google-research",
      name: "papervizagent",
      allowed: false,
    });
    expect(hasAllowedOwnerRule("f4ah6o", defaultCfg)).toBe(true);
    expect(hasAllowedOwnerRule("google-research", defaultCfg)).toBe(false);

    const strictCfg = parseGuardConfig(makeEnv({ ALLOW_PUBLIC_READ: "false" }));
    expect(strictCfg.allowPublicRead).toBe(false);
    expect(assertReadableRepo("f4ah6o/demo", strictCfg)).toEqual({
      owner: "f4ah6o",
      name: "demo",
      allowed: true,
    });
    expect(() => assertReadableRepo("google-research/papervizagent", strictCfg)).toThrow(
      GuardError,
    );
  });

  it("forbids writes to protected branches and non-prefixed branches", () => {
    const cfg = parseGuardConfig(makeEnv());
    expect(assertWritableBranch("gemini/update-readme", cfg)).toBe("gemini/update-readme");
    expect(() => assertWritableBranch("main", cfg)).toThrow(GuardError);
    expect(() => assertWritableBranch("master", cfg)).toThrow(GuardError);
    expect(() => assertWritableBranch("feature/foo", cfg)).toThrow(GuardError);
    expect(() => assertWritableBranch("gemini/../main", cfg)).toThrow(GuardError);
  });

  it("validates file paths, counts, duplicates, and byte limits", () => {
    const cfg = parseGuardConfig(makeEnv());
    expect(
      assertValidFileChanges(
        [
          { action: "upsert", path: "docs/a.md", content: "hello" },
          { action: "delete", path: "docs/old.md" },
        ],
        cfg,
      ),
    ).toHaveLength(2);

    expect(() =>
      assertValidFileChanges([{ action: "upsert", path: "../escape.txt", content: "x" }], cfg),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges([{ action: "upsert", path: ".git/config", content: "x" }], cfg),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges(
        [{ action: "upsert", path: "big.txt", content: "a".repeat(101) }],
        cfg,
      ),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges(
        [
          { action: "upsert", path: "a.txt", content: "1" },
          { action: "upsert", path: "a.txt", content: "2" },
        ],
        cfg,
      ),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges(
        [
          { action: "upsert", path: "1.txt", content: "1" },
          { action: "upsert", path: "2.txt", content: "2" },
          { action: "upsert", path: "3.txt", content: "3" },
          { action: "upsert", path: "4.txt", content: "4" },
        ],
        cfg,
      ),
    ).toThrow(GuardError);
  });

  it("validates patch changes (mutually exclusive edits/unified_diff, expected_sha, and size limit)", () => {
    const cfg = parseGuardConfig(makeEnv());
    const validSha = "a".repeat(40);

    expect(
      assertValidFileChanges(
        [
          {
            action: "patch",
            path: "src/a.ts",
            edits: [{ old_text: "foo", new_text: "bar" }],
            expected_sha: validSha,
          },
          {
            action: "patch",
            path: "src/b.ts",
            unified_diff: "@@ -1 +1 @@\n-a\n+b\n",
            mode: "100755",
          },
        ],
        cfg,
      ),
    ).toHaveLength(2);

    expect(() => assertValidFileChanges([{ action: "patch", path: "src/a.ts" }], cfg)).toThrow(
      GuardError,
    );
    expect(() =>
      assertValidFileChanges(
        [
          {
            action: "patch",
            path: "src/a.ts",
            edits: [{ old_text: "a", new_text: "b" }],
            unified_diff: "@@ -1 +1 @@\n-a\n+b\n",
          },
        ],
        cfg,
      ),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges(
        [
          {
            action: "patch",
            path: "src/a.ts",
            edits: [{ old_text: "", new_text: "b" }],
          },
        ],
        cfg,
      ),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges(
        [
          {
            action: "patch",
            path: "src/a.ts",
            edits: [{ old_text: "a", new_text: "b" }],
            expected_sha: "not-a-sha",
          },
        ],
        cfg,
      ),
    ).toThrow(GuardError);
    expect(() =>
      assertValidFileChanges(
        [
          {
            action: "patch",
            path: "src/a.ts",
            unified_diff: `@@ -1 +1 @@\n-${"x".repeat(101)}\n+y\n`,
          },
        ],
        cfg,
      ),
    ).toThrow(GuardError);
  });
});
