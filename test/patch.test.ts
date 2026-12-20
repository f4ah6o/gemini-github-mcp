import { describe, expect, it } from "vitest";
import { PatchError, applyFilePatch, applyPatchEdits, applyUnifiedDiff } from "../src/patch.js";

describe("patch engine", () => {
  describe("applyPatchEdits", () => {
    it("applies ordered search-and-replace edits and preserves literal $ patterns", () => {
      const original = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
      const result = applyPatchEdits(
        original,
        [
          { old_text: "const a = 1;", new_text: "const a = '$& $1';" },
          { old_text: "const b = 2;\n", new_text: "" },
        ],
        "src/demo.ts",
      );

      expect(result.content).toBe("const a = '$& $1';\nconst c = 3;\n");
      expect(result.appliedCount).toBe(2);
      expect(result.replacements).toBe(2);
    });

    it("rejects ambiguous matches unless replace_all is true", () => {
      const original = "foo\nbar\nfoo\n";
      expect(() =>
        applyPatchEdits(original, [{ old_text: "foo", new_text: "baz" }], "dup.txt"),
      ).toThrow(PatchError);

      const replacedAll = applyPatchEdits(
        original,
        [{ old_text: "foo", new_text: "baz", replace_all: true }],
        "dup.txt",
      );
      expect(replacedAll.content).toBe("baz\nbar\nbaz\n");
      expect(replacedAll.replacements).toBe(2);
    });

    it("throws PatchError when old_text is not found", () => {
      expect(() =>
        applyPatchEdits("hello world\n", [{ old_text: "missing", new_text: "x" }], "a.txt"),
      ).toThrow(PatchError);
    });

    it("preserves CRLF when matching LF-only edits against a CRLF file", () => {
      const original = "line1\r\nline2\r\nline3\r\n";
      const result = applyPatchEdits(
        original,
        [{ old_text: "line1\nline2", new_text: "line1\nupdated" }],
        "win.txt",
      );
      expect(result.content).toBe("line1\r\nupdated\r\nline3\r\n");
    });
  });

  describe("applyUnifiedDiff", () => {
    it("applies multi-hunk unified diff with cumulative line offsets", () => {
      const original = ["one", "two", "three", "four", "five", "six", "seven", ""].join("\n");
      const diff = [
        "diff --git a/file.txt b/file.txt",
        "index 1111111..2222222 100644",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -1,3 +1,4 @@",
        " one",
        "-two",
        "+TWO",
        "+two-point-five",
        " three",
        "@@ -6,2 +7,2 @@",
        " six",
        "-seven",
        "+SEVEN",
        "",
      ].join("\n");

      const result = applyUnifiedDiff(original, diff, "file.txt");
      expect(result.appliedCount).toBe(2);
      expect(result.content).toBe(
        ["one", "TWO", "two-point-five", "three", "four", "five", "six", "SEVEN", ""].join("\n"),
      );
    });

    it("falls back to unique context match when hunk line numbers are shifted", () => {
      const original = "header\n\nalpha\nbeta\ngamma\n";
      const diff = ["@@ -10,3 +10,3 @@", " alpha", "-beta", "+BETA", " gamma"].join("\n");
      const result = applyUnifiedDiff(original, diff, "shifted.txt");
      expect(result.content).toBe("header\n\nalpha\nBETA\ngamma\n");
    });

    it("handles empty file insertion and no-newline-at-EOF markers", () => {
      const inserted = applyUnifiedDiff(
        "",
        "@@ -0,0 +1,2 @@\n+first\n+second\n\\ No newline at end of file\n",
        "empty.txt",
      );
      expect(inserted.content).toBe("first\nsecond");

      const restoredNewline = applyUnifiedDiff(
        "first\nsecond",
        "@@ -1,2 +1,2 @@\n first\n-second\n\\ No newline at end of file\n+second\n",
        "empty.txt",
      );
      expect(restoredNewline.content).toBe("first\nsecond\n");
    });

    it("preserves CRLF line endings when applying unified diff", () => {
      const original = "a\r\nb\r\nc\r\n";
      const diff = "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";
      const result = applyUnifiedDiff(original, diff, "crlf.txt");
      expect(result.content).toBe("a\r\nB\r\nc\r\n");
    });

    it("rejects mismatched, ambiguous, or multi-file unified diffs", () => {
      expect(() =>
        applyUnifiedDiff("a\nb\nc\n", "@@ -1,2 +1,2 @@\n a\n-z\n+Z\n", "bad.txt"),
      ).toThrow(PatchError);

      expect(() =>
        applyUnifiedDiff("x\ny\nx\ny\n", "@@ -10,2 +10,2 @@\n x\n-y\n+Y\n", "ambiguous.txt"),
      ).toThrow(PatchError);

      const multiFileDiff = [
        "diff --git a/a.txt b/a.txt",
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "diff --git a/b.txt b/b.txt",
        "--- a/b.txt",
        "+++ b/b.txt",
        "@@ -1 +1 @@",
        "-b",
        "+B",
      ].join("\n");
      expect(() => applyUnifiedDiff("a\n", multiFileDiff, "a.txt")).toThrow(PatchError);
    });
  });

  describe("applyFilePatch", () => {
    it("dispatches edits and unified_diff strategies", () => {
      const byEdits = applyFilePatch("hello\n", {
        action: "patch",
        path: "a.txt",
        edits: [{ old_text: "hello", new_text: "hi" }],
      });
      expect(byEdits).toEqual({ content: "hi\n", strategy: "edits", appliedCount: 1 });

      const byDiff = applyFilePatch("hello\n", {
        action: "patch",
        path: "a.txt",
        unified_diff: "@@ -1 +1 @@\n-hello\n+hi\n",
      });
      expect(byDiff).toEqual({ content: "hi\n", strategy: "unified_diff", appliedCount: 1 });
    });
  });
});
