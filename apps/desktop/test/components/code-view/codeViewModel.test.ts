/**
 * Unit tests for `<CodeView>` model helpers: high-line plain-text cutoff, worker pool sizing,
 * Light/Dark theme resolution, FNV-1a item versioning, and unified patch parsing with raw fallback.
 */
import { describe, expect, test } from "bun:test";
import {
  buildFileCodeViewItem,
  countTextLines,
  HIGH_LINE_COUNT_THRESHOLD,
  parsePatchForCodeView,
  resolveCodeViewThemeName,
  resolveCodeViewTokenizeMaxLength,
  resolveDiffWorkerPoolSize,
} from "@/components/code-view/codeViewModel";

describe("codeViewModel", () => {
  test("drops syntax highlighting via tokenizeMaxLength: 0 above the high-line threshold", () => {
    expect(resolveCodeViewTokenizeMaxLength(1)).toBeUndefined();
    expect(
      resolveCodeViewTokenizeMaxLength(HIGH_LINE_COUNT_THRESHOLD),
    ).toBeUndefined();
    expect(
      resolveCodeViewTokenizeMaxLength(HIGH_LINE_COUNT_THRESHOLD + 1),
    ).toBe(0);
    expect(resolveCodeViewTokenizeMaxLength(101, 100)).toBe(0);
  });

  test("clamps worker pool size strictly between 2 and 6 based on logical CPU count", () => {
    expect(resolveDiffWorkerPoolSize(1)).toBe(2);
    expect(resolveDiffWorkerPoolSize(4)).toBe(2);
    expect(resolveDiffWorkerPoolSize(8)).toBe(4);
    expect(resolveDiffWorkerPoolSize(16)).toBe(6);
    expect(resolveDiffWorkerPoolSize(64)).toBe(6);
  });

  test("maps resolved light/dark theme modes to Pierre theme names", () => {
    expect(resolveCodeViewThemeName("light")).toBe("pierre-light");
    expect(resolveCodeViewThemeName("dark")).toBe("pierre-dark");
  });

  test("counts text lines accurately with and without trailing newlines", () => {
    expect(countTextLines("")).toBe(0);
    expect(countTextLines("single line")).toBe(1);
    expect(countTextLines("a\nb\n")).toBe(2);
    expect(countTextLines("a\nb\nc")).toBe(3);
  });

  test("builds deterministic versioned file items that change when content updates", () => {
    const first = buildFileCodeViewItem({
      path: "src/main.rs",
      content: "fn main() {}\n",
    });
    const same = buildFileCodeViewItem({
      path: "src/main.rs",
      content: "fn main() {}\n",
    });
    const modified = buildFileCodeViewItem({
      path: "src/main.rs",
      content: 'fn main() { println!("hi"); }\n',
    });

    expect(first.type).toBe("file");
    expect(first.version).toBe(same.version);
    expect(first.file.cacheKey).toBe(same.file.cacheKey);
    expect(modified.version).not.toBe(first.version);
    expect(modified.file.cacheKey).not.toBe(first.file.cacheKey);
  });

  test("parses valid unified diffs and falls back safely to raw text on invalid patches", () => {
    const validPatch = [
      "diff --git a/src/lib.rs b/src/lib.rs",
      "index 1111111..2222222 100644",
      "--- a/src/lib.rs",
      "+++ b/src/lib.rs",
      "@@ -1,2 +1,2 @@",
      "-pub fn old() {}",
      "+pub fn next() {}",
      " ",
    ].join("\n");

    const parsed = parsePatchForCodeView(validPatch, "test-scope");
    expect(parsed.kind).toBe("files");
    if (parsed.kind === "files") {
      expect(parsed.files.length).toBe(1);
      expect(parsed.files[0]?.name).toBe("src/lib.rs");
    }

    const empty = parsePatchForCodeView("   ", "test-scope");
    expect(empty.kind).toBe("raw");

    const invalid = parsePatchForCodeView("not a unified diff", "test-scope");
    expect(invalid.kind).toBe("raw");
    if (invalid.kind === "raw") {
      expect(invalid.text).toBe("not a unified diff");
    }
  });
});
