import type { Env, FileChange, GuardConfig } from "./types.js";

export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardError";
  }
}

const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_SAFE_PATTERN = /^[A-Za-z0-9._/-]+$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return fallback;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  return fallback;
}

export function parseGuardConfig(env: Env): GuardConfig {
  const allowedRepos = (env.ALLOWED_REPOS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const protectedBranches = new Set(
    (env.PROTECTED_BRANCHES ?? "main,master")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const allowedBranchPrefix = (env.ALLOWED_BRANCH_PREFIX ?? "gemini/").trim();

  return {
    allowedRepos,
    allowPublicRead: parseBooleanFlag(env.ALLOW_PUBLIC_READ, true),
    allowedBranchPrefix,
    protectedBranches,
    maxFilesPerCommit: parsePositiveInt(env.MAX_FILES_PER_COMMIT, 20),
    maxFileBytes: parsePositiveInt(env.MAX_FILE_BYTES, 512 * 1024),
  };
}

export function assertValidRepoName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !REPO_SEGMENT_PATTERN.test(trimmed)) {
    throw new GuardError(
      `Invalid repository name "${name}". Use only letters, numbers, ".", "_", or "-".`,
    );
  }
  return trimmed;
}

export function parseRepo(repo: string): { owner: string; name: string } {
  const trimmed = repo.trim();
  if (!REPO_PATTERN.test(trimmed)) {
    throw new GuardError(`Invalid repository format "${repo}". Expected "owner/repo".`);
  }
  const [owner, name] = trimmed.split("/");
  if (!owner || !name) {
    throw new GuardError(`Invalid repository format "${repo}". Expected "owner/repo".`);
  }
  return { owner, name };
}

function matchesRepoRule(repo: string, rule: string): boolean {
  const normalizedRepo = repo.toLowerCase();
  const normalizedRule = rule.toLowerCase();
  if (normalizedRule.endsWith("/*")) {
    const ownerPrefix = normalizedRule.slice(0, -1); // includes trailing "/"
    return normalizedRepo.startsWith(ownerPrefix);
  }
  return normalizedRepo === normalizedRule;
}

export function isAllowedRepo(repo: string, config: GuardConfig): boolean {
  if (config.allowedRepos.length === 0) return false;
  const trimmed = repo.trim();
  if (!REPO_PATTERN.test(trimmed)) return false;
  return config.allowedRepos.some((rule) => matchesRepoRule(trimmed, rule));
}

export function hasAllowedOwnerRule(owner: string, config: GuardConfig): boolean {
  const normalizedOwner = owner.trim().toLowerCase();
  if (!normalizedOwner) return false;
  return config.allowedRepos.some((rule) => rule.toLowerCase().startsWith(`${normalizedOwner}/`));
}

export function assertReadableRepo(
  repo: string,
  config: GuardConfig,
): { owner: string; name: string; allowed: boolean } {
  const parsed = parseRepo(repo);
  const canonical = `${parsed.owner}/${parsed.name}`;
  if (isAllowedRepo(canonical, config)) {
    return { ...parsed, allowed: true };
  }
  if (config.allowPublicRead) {
    return { ...parsed, allowed: false };
  }
  assertAllowedRepo(canonical, config);
  return { ...parsed, allowed: true };
}

export function assertAllowedRepo(
  repo: string,
  config: GuardConfig,
): { owner: string; name: string } {
  const parsed = parseRepo(repo);
  if (config.allowedRepos.length === 0) {
    throw new GuardError(
      "ALLOWED_REPOS is not configured. Refusing repository access (fail-closed).",
    );
  }
  const canonical = `${parsed.owner}/${parsed.name}`;
  const allowed = config.allowedRepos.some((rule) => matchesRepoRule(canonical, rule));
  if (!allowed) {
    throw new GuardError(
      `Repository "${canonical}" is not permitted by ALLOWED_REPOS (${config.allowedRepos.join(", ")}).`,
    );
  }
  return parsed;
}

export function assertSafeBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    !BRANCH_SAFE_PATTERN.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//")
  ) {
    throw new GuardError(`Invalid branch name "${branch}".`);
  }
  return trimmed;
}

export function assertSafeTagName(tag: string): string {
  const trimmed = tag.trim();
  if (
    !trimmed ||
    !BRANCH_SAFE_PATTERN.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//")
  ) {
    throw new GuardError(`Invalid tag name "${tag}".`);
  }
  return trimmed;
}

export function assertWritableBranch(branch: string, config: GuardConfig): string {
  const safeBranch = assertSafeBranchName(branch);
  if (config.protectedBranches.has(safeBranch)) {
    throw new GuardError(`Direct writes to protected branch "${safeBranch}" are forbidden.`);
  }
  if (config.allowedBranchPrefix && !safeBranch.startsWith(config.allowedBranchPrefix)) {
    throw new GuardError(`Branch "${safeBranch}" must start with "${config.allowedBranchPrefix}".`);
  }
  return safeBranch;
}

export function assertValidFilePath(filePath: string): string {
  const normalized = filePath.trim();
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes("\\") ||
    normalized.includes("\0")
  ) {
    throw new GuardError(`Invalid file path "${filePath}".`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg === ".git") {
      throw new GuardError(`Disallowed path segment in "${filePath}".`);
    }
  }
  return normalized;
}

export function assertValidFileChanges(changes: FileChange[], config: GuardConfig): FileChange[] {
  if (changes.length === 0) {
    throw new GuardError("At least one file change is required.");
  }
  if (changes.length > config.maxFilesPerCommit) {
    throw new GuardError(
      `Too many files in a single commit (${changes.length} > max ${config.maxFilesPerCommit}).`,
    );
  }

  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const validated: FileChange[] = [];

  for (const change of changes) {
    const safePath = assertValidFilePath(change.path);
    if (seen.has(safePath)) {
      throw new GuardError(`Duplicate file path "${safePath}" in commit.`);
    }
    seen.add(safePath);

    if (change.action === "upsert") {
      const byteLength = encoder.encode(change.content).byteLength;
      if (byteLength > config.maxFileBytes) {
        throw new GuardError(
          `File "${safePath}" exceeds size limit (${byteLength} > max ${config.maxFileBytes} bytes).`,
        );
      }
      validated.push({
        path: safePath,
        action: "upsert",
        content: change.content,
        ...(change.mode ? { mode: change.mode } : {}),
      });
    } else if (change.action === "patch") {
      const hasEdits = Array.isArray(change.edits) && change.edits.length > 0;
      const hasDiff =
        typeof change.unified_diff === "string" && change.unified_diff.trim().length > 0;
      if (hasEdits === hasDiff) {
        throw new GuardError(
          `Patch change for "${safePath}" must provide either non-empty "edits" or "unified_diff" (not both).`,
        );
      }

      let normalizedExpectedSha: string | undefined;
      if (change.expected_sha !== undefined) {
        const trimmedSha = change.expected_sha.trim();
        if (!GIT_SHA_PATTERN.test(trimmedSha)) {
          throw new GuardError(
            `Invalid expected_sha "${change.expected_sha}" for "${safePath}". Expected 40-character hex git blob SHA.`,
          );
        }
        normalizedExpectedSha = trimmedSha;
      }

      if (hasEdits && change.edits) {
        let totalPatchBytes = 0;
        for (let i = 0; i < change.edits.length; i++) {
          const edit = change.edits[i];
          if (!edit || edit.old_text.length === 0) {
            throw new GuardError(
              `Patch edit #${i + 1} for "${safePath}" must have non-empty old_text.`,
            );
          }
          totalPatchBytes +=
            encoder.encode(edit.old_text).byteLength + encoder.encode(edit.new_text).byteLength;
        }
        if (totalPatchBytes > config.maxFileBytes) {
          throw new GuardError(
            `Patch payload for "${safePath}" exceeds size limit (${totalPatchBytes} > max ${config.maxFileBytes} bytes).`,
          );
        }
        validated.push({
          path: safePath,
          action: "patch",
          edits: change.edits,
          ...(normalizedExpectedSha ? { expected_sha: normalizedExpectedSha } : {}),
          ...(change.mode ? { mode: change.mode } : {}),
        });
      } else if (change.unified_diff) {
        const diffBytes = encoder.encode(change.unified_diff).byteLength;
        if (diffBytes > config.maxFileBytes) {
          throw new GuardError(
            `Patch payload for "${safePath}" exceeds size limit (${diffBytes} > max ${config.maxFileBytes} bytes).`,
          );
        }
        validated.push({
          path: safePath,
          action: "patch",
          unified_diff: change.unified_diff,
          ...(normalizedExpectedSha ? { expected_sha: normalizedExpectedSha } : {}),
          ...(change.mode ? { mode: change.mode } : {}),
        });
      }
    } else {
      validated.push({ path: safePath, action: "delete" });
    }
  }

  return validated;
}
