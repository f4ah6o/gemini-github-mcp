import type { PatchEdit, PatchFileChange } from "./types.js";

export class PatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchError";
  }
}

interface HunkLine {
  type: "context" | "remove" | "add";
  text: string;
}

interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: HunkLine[];
  oldNoNewline: boolean;
  newNoNewline: boolean;
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

export function applyPatchEdits(
  original: string,
  edits: PatchEdit[],
  filePath: string,
): { content: string; appliedCount: number; replacements: number } {
  if (edits.length === 0) {
    throw new PatchError(`Patch edits for "${filePath}" must not be empty.`);
  }

  let current = original;
  let replacements = 0;

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (!edit || !edit.old_text) {
      throw new PatchError(`Patch edit #${i + 1} for "${filePath}" has empty old_text.`);
    }

    let matchText = edit.old_text;
    let replaceText = edit.new_text;
    let count = countOccurrences(current, matchText);

    // If target file uses CRLF and the caller supplied LF-only old_text, try CRLF-normalized match.
    if (
      count === 0 &&
      current.includes("\r\n") &&
      !edit.old_text.includes("\r\n") &&
      edit.old_text.includes("\n")
    ) {
      const crlfOld = edit.old_text.replace(/\n/g, "\r\n");
      const crlfCount = countOccurrences(current, crlfOld);
      if (crlfCount > 0) {
        matchText = crlfOld;
        replaceText = edit.new_text.replace(/\r?\n/g, "\r\n");
        count = crlfCount;
      }
    }

    if (count === 0) {
      throw new PatchError(`Patch edit #${i + 1} failed for "${filePath}": old_text not found.`);
    }
    if (count > 1 && !edit.replace_all) {
      throw new PatchError(
        `Patch edit #${i + 1} failed for "${filePath}": old_text matched ${count} times (provide more surrounding context or set replace_all: true).`,
      );
    }

    current = current.split(matchText).join(replaceText);
    replacements += count;
  }

  return {
    content: current,
    appliedCount: edits.length,
    replacements,
  };
}

function parseUnifiedDiff(diffText: string, filePath: string): ParsedHunk[] {
  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const hunks: ParsedHunk[] = [];
  let current: ParsedHunk | null = null;
  let lastLineType: HunkLine["type"] | null = null;
  let oldSeen = 0;
  let newSeen = 0;

  for (const line of rawLines) {
    const headerMatch = HUNK_HEADER_PATTERN.exec(line);
    if (headerMatch) {
      const oldStart = Number.parseInt(headerMatch[1] ?? "0", 10);
      const oldCount = headerMatch[2] !== undefined ? Number.parseInt(headerMatch[2], 10) : 1;
      const newStart = Number.parseInt(headerMatch[3] ?? "0", 10);
      const newCount = headerMatch[4] !== undefined ? Number.parseInt(headerMatch[4], 10) : 1;
      current = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
        oldNoNewline: false,
        newNoNewline: false,
      };
      hunks.push(current);
      lastLineType = null;
      oldSeen = 0;
      newSeen = 0;
      continue;
    }

    if (line.startsWith("diff --git ")) {
      if (hunks.length > 0) {
        throw new PatchError(
          `Invalid unified_diff for "${filePath}": multiple files detected in a single patch change.`,
        );
      }
      continue;
    }

    if (!current) {
      if (
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("index ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.trim() === ""
      ) {
        continue;
      }
      throw new PatchError(
        `Invalid unified_diff for "${filePath}": unexpected line before hunk header: "${line}".`,
      );
    }

    if (
      (line.startsWith("--- ") || line.startsWith("+++ ")) &&
      oldSeen >= current.oldCount &&
      newSeen >= current.newCount
    ) {
      throw new PatchError(
        `Invalid unified_diff for "${filePath}": multiple files detected in a single patch change.`,
      );
    }

    if (line.startsWith("\\")) {
      if (lastLineType === "remove") {
        current.oldNoNewline = true;
      } else if (lastLineType === "add") {
        current.newNoNewline = true;
      } else if (lastLineType === "context") {
        current.oldNoNewline = true;
        current.newNoNewline = true;
      }
      continue;
    }

    if (line === "") {
      if (oldSeen >= current.oldCount && newSeen >= current.newCount) {
        continue;
      }
      current.lines.push({ type: "context", text: "" });
      lastLineType = "context";
      oldSeen++;
      newSeen++;
      continue;
    }

    const prefix = line[0];
    const body = line.slice(1);
    if (prefix === " ") {
      current.lines.push({ type: "context", text: body });
      lastLineType = "context";
      oldSeen++;
      newSeen++;
    } else if (prefix === "-") {
      current.lines.push({ type: "remove", text: body });
      lastLineType = "remove";
      oldSeen++;
    } else if (prefix === "+") {
      current.lines.push({ type: "add", text: body });
      lastLineType = "add";
      newSeen++;
    } else {
      throw new PatchError(
        `Invalid unified_diff for "${filePath}": unrecognized hunk line prefix "${prefix ?? ""}".`,
      );
    }
  }

  if (hunks.length === 0) {
    throw new PatchError(`Invalid unified_diff for "${filePath}": no @@ hunks found.`);
  }

  return hunks;
}

function matchesAt(lines: string[], startIndex: number, expected: string[]): boolean {
  if (startIndex < 0 || startIndex + expected.length > lines.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (lines[startIndex + i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

export function applyUnifiedDiff(
  original: string,
  diffText: string,
  filePath: string,
): { content: string; appliedCount: number } {
  const hunks = parseUnifiedDiff(diffText, filePath);
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const normalizedOriginal = original.replace(/\r\n/g, "\n");
  const originalEndsWithNewline = normalizedOriginal.endsWith("\n");
  const originalLines =
    normalizedOriginal === ""
      ? []
      : originalEndsWithNewline
        ? normalizedOriginal.slice(0, -1).split("\n")
        : normalizedOriginal.split("\n");

  const resultLines = [...originalLines];
  let hasTrailingNewline = originalEndsWithNewline;
  let offset = 0;
  let minSearchIndex = 0;

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    if (!hunk) continue;

    const expectedOld = hunk.lines.filter((l) => l.type !== "add").map((l) => l.text);
    const replacementNew = hunk.lines.filter((l) => l.type !== "remove").map((l) => l.text);
    const preferredIndex = Math.max(0, hunk.oldStart === 0 ? 0 : hunk.oldStart - 1 + offset);

    let applyIndex = -1;
    if (expectedOld.length === 0) {
      applyIndex = Math.min(Math.max(preferredIndex, minSearchIndex), resultLines.length);
    } else if (
      preferredIndex >= minSearchIndex &&
      matchesAt(resultLines, preferredIndex, expectedOld)
    ) {
      applyIndex = preferredIndex;
    } else {
      const candidates: number[] = [];
      const maxStart = resultLines.length - expectedOld.length;
      for (let pos = minSearchIndex; pos <= maxStart; pos++) {
        if (matchesAt(resultLines, pos, expectedOld)) {
          candidates.push(pos);
        }
      }
      if (candidates.length === 1 && candidates[0] !== undefined) {
        applyIndex = candidates[0];
      } else if (candidates.length > 1) {
        throw new PatchError(
          `Unified diff hunk #${i + 1} failed for "${filePath}": context matched ${candidates.length} locations ambiguously.`,
        );
      } else {
        throw new PatchError(
          `Unified diff hunk #${i + 1} failed for "${filePath}": context lines do not match target file.`,
        );
      }
    }

    const touchesEnd = applyIndex + expectedOld.length === resultLines.length;
    resultLines.splice(applyIndex, expectedOld.length, ...replacementNew);
    offset += replacementNew.length - expectedOld.length;
    minSearchIndex = applyIndex + replacementNew.length;

    if (touchesEnd || hunk.newNoNewline || hunk.oldNoNewline) {
      if (hunk.newNoNewline) {
        hasTrailingNewline = false;
      } else if (hunk.oldNoNewline) {
        hasTrailingNewline = true;
      } else if (originalLines.length === 0 && replacementNew.length > 0) {
        hasTrailingNewline = true;
      }
    }
  }

  const joined = resultLines.join(eol);
  const content = resultLines.length === 0 ? "" : hasTrailingNewline ? `${joined}${eol}` : joined;

  return {
    content,
    appliedCount: hunks.length,
  };
}

export function applyFilePatch(
  original: string,
  change: PatchFileChange,
): { content: string; strategy: "edits" | "unified_diff"; appliedCount: number } {
  if (change.edits && change.edits.length > 0) {
    const result = applyPatchEdits(original, change.edits, change.path);
    return {
      content: result.content,
      strategy: "edits",
      appliedCount: result.appliedCount,
    };
  }
  if (change.unified_diff) {
    const result = applyUnifiedDiff(original, change.unified_diff, change.path);
    return {
      content: result.content,
      strategy: "unified_diff",
      appliedCount: result.appliedCount,
    };
  }
  throw new PatchError(
    `Patch change for "${change.path}" must provide either "edits" or "unified_diff".`,
  );
}
