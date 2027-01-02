/**
 * Unit tests for multi-type read-only file preview routing across code, high-line text,
 * Markdown, safe base64 SVG, static raster images, oversized images, binary files, and 8 MiB truncated text.
 */
import { describe, expect, test } from "bun:test";
import { HIGH_LINE_COUNT_THRESHOLD } from "@/components/code-view/codeViewModel";
import {
  classifyWorkspaceFilePreview,
  formatFileByteSize,
  resolvePendingPreviewLineScroll,
  sanitizePreviewErrorMessage,
  splitBreadcrumbSegments,
} from "@/features/workspace/file-preview/filePreviewModel";

const EIGHT_MIB = 8 * 1024 * 1024;
const BASE_TEXT_META = {
  contentSha256: "sha256-fixture",
  modifiedUnixMs: 1_700_000_000_000,
  editable: true,
};

describe("filePreviewModel", () => {
  test("routes normal code and high-line code with automatic highLineMode toggle", () => {
    const normal = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "src/main.rs",
      content: "fn main() {}\n",
      byteLength: 13,
      lineCount: 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "rs",
      ...BASE_TEXT_META,
    });
    expect(normal.kind).toBe("code");
    if (normal.kind === "code") {
      expect(normal.highLineMode).toBe(false);
      expect(normal.truncated).toBe(false);
    }

    const highLine = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "logs/big.log",
      content: "line\n".repeat(HIGH_LINE_COUNT_THRESHOLD + 1),
      byteLength: 26_000,
      lineCount: HIGH_LINE_COUNT_THRESHOLD + 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "log",
      ...BASE_TEXT_META,
    });
    expect(highLine.kind).toBe("code");
    if (highLine.kind === "code") {
      expect(highLine.highLineMode).toBe(true);
    }
  });

  test("routes Markdown files with rendered default when complete and source default when truncated", () => {
    const complete = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "docs/README.md",
      content: "# Hello\n",
      byteLength: 8,
      lineCount: 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "md",
      ...BASE_TEXT_META,
    });
    expect(complete.kind).toBe("markdown");
    if (complete.kind === "markdown") {
      expect(complete.defaultMode).toBe("rendered");
    }

    const truncated = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "docs/HUGE.mdx",
      content: "# Truncated prefix",
      byteLength: EIGHT_MIB + 512,
      lineCount: 1200,
      truncated: true,
      limitBytes: EIGHT_MIB,
      extension: "mdx",
      ...BASE_TEXT_META,
    });
    expect(truncated.kind).toBe("markdown");
    if (truncated.kind === "markdown") {
      expect(truncated.defaultMode).toBe("source");
      expect(truncated.truncated).toBe(true);
    }
  });

  test("routes SVG files to safe base64 data URL image preview (supporting UTF-8 CJK) and disables image when truncated", () => {
    const svgText =
      '<svg xmlns="http://www.w3.org/2000/svg"><title>图标</title></svg>';
    const complete = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "assets/logo.svg",
      content: svgText,
      byteLength: new TextEncoder().encode(svgText).byteLength,
      lineCount: 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "svg",
      ...BASE_TEXT_META,
    });
    expect(complete.kind).toBe("svg");
    if (complete.kind === "svg") {
      expect(complete.defaultMode).toBe("rendered");
      expect(complete.safeDataUrl).toStartWith("data:image/svg+xml;base64,");
    }

    const truncated = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "assets/huge.svg",
      content: "<svg>",
      byteLength: EIGHT_MIB + 10,
      lineCount: 500,
      truncated: true,
      limitBytes: EIGHT_MIB,
      extension: "svg",
      ...BASE_TEXT_META,
    });
    expect(truncated.kind).toBe("svg");
    if (truncated.kind === "svg") {
      expect(truncated.safeDataUrl).toBeNull();
      expect(truncated.defaultMode).toBe("source");
    }
  });

  test("routes static raster images, oversized images, binary files, and 8 MiB truncated text cleanly", () => {
    const img = classifyWorkspaceFilePreview({
      kind: "image",
      relativePath: "assets/banner.png",
      mimeType: "image/png",
      byteLength: 1024,
      dataBase64: "iVBORw0KGgo=",
    });
    expect(img.kind).toBe("image");
    if (img.kind === "image") {
      expect(img.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
    }

    const hugeImg = classifyWorkspaceFilePreview({
      kind: "too_large_image",
      relativePath: "assets/huge.png",
      mimeType: "image/png",
      byteLength: EIGHT_MIB + 1,
      limitBytes: EIGHT_MIB,
    });
    expect(hugeImg.kind).toBe("too_large_image");

    const bin = classifyWorkspaceFilePreview({
      kind: "binary",
      relativePath: "dist/app.wasm",
      byteLength: 4096,
      extension: "wasm",
      mimeType: "application/wasm",
    });
    expect(bin.kind).toBe("binary");

    const truncatedText = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "data/dump.txt",
      content: "safe 256 KiB prefix",
      byteLength: EIGHT_MIB + 4096,
      lineCount: 500,
      truncated: true,
      limitBytes: EIGHT_MIB,
      extension: "txt",
      ...BASE_TEXT_META,
    });
    expect(truncatedText.kind).toBe("code");
    if (truncatedText.kind === "code") {
      expect(truncatedText.truncated).toBe(true);
      expect(truncatedText.byteLength).toBe(EIGHT_MIB + 4096);
    }
  });

  test("formats byte sizes, breadcrumb segments, and strips absolute workspace prefixes from errors", () => {
    expect(formatFileByteSize(512)).toBe("512 B");
    expect(formatFileByteSize(2048)).toBe("2.0 KiB");
    expect(formatFileByteSize(EIGHT_MIB)).toBe("8.00 MiB");
    expect(splitBreadcrumbSegments("apps/desktop/ui/App.tsx")).toEqual([
      "apps",
      "desktop",
      "ui",
      "App.tsx",
    ]);
    expect(
      sanitizePreviewErrorMessage(
        new Error("Failed to read D:\\Project\\Pamu\\secret.txt"),
        "D:\\Project\\Pamu",
      ),
    ).toBe("Failed to read \\secret.txt");
  });

  test("preserves initial grep scroll request across cold worker pool start, idle rebuilds, and nonce repeats", () => {
    // 1. Cold start: viewer is still on RawCodeFallback -> do NOT consume or drop request.
    const cold = resolvePendingPreviewLineScroll({
      codeTargetPath: "src/main.rs",
      targetLineNumber: 42,
      targetLineNonce: 1,
      viewerReady: false,
      lastAppliedScrollKey: null,
    });
    expect(cold).toEqual({ nextAppliedScrollKey: null, scrollTarget: null });

    // 2. Worker pool ready: mounts PierreCodeView -> executes queued jump.
    const ready = resolvePendingPreviewLineScroll({
      codeTargetPath: "src/main.rs",
      targetLineNumber: 42,
      targetLineNonce: 1,
      viewerReady: true,
      lastAppliedScrollKey: cold.nextAppliedScrollKey,
    });
    expect(ready).toEqual({
      nextAppliedScrollKey: "src/main.rs:1:42",
      scrollTarget: { id: "file:src/main.rs", lineNumber: 42 },
    });

    // 3. Re-render with same applied key is idempotent (no duplicate jump).
    const repeatRender = resolvePendingPreviewLineScroll({
      codeTargetPath: "src/main.rs",
      targetLineNumber: 42,
      targetLineNonce: 1,
      viewerReady: true,
      lastAppliedScrollKey: ready.nextAppliedScrollKey,
    });
    expect(repeatRender).toEqual({
      nextAppliedScrollKey: "src/main.rs:1:42",
      scrollTarget: null,
    });

    // 4. 30s idle worker pool rebuild: unmounts back to fallback then re-mounts -> re-applies jump.
    const poolDisposed = resolvePendingPreviewLineScroll({
      codeTargetPath: "src/main.rs",
      targetLineNumber: 42,
      targetLineNonce: 1,
      viewerReady: false,
      lastAppliedScrollKey: repeatRender.nextAppliedScrollKey,
    });
    expect(poolDisposed).toEqual({
      nextAppliedScrollKey: null,
      scrollTarget: null,
    });
    const poolRebuilt = resolvePendingPreviewLineScroll({
      codeTargetPath: "src/main.rs",
      targetLineNumber: 42,
      targetLineNonce: 1,
      viewerReady: true,
      lastAppliedScrollKey: poolDisposed.nextAppliedScrollKey,
    });
    expect(poolRebuilt.scrollTarget).toEqual({
      id: "file:src/main.rs",
      lineNumber: 42,
    });

    // 5. Clicking same match again increments nonce -> re-triggers jump cleanly.
    const nextNonce = resolvePendingPreviewLineScroll({
      codeTargetPath: "src/main.rs",
      targetLineNumber: 42,
      targetLineNonce: 2,
      viewerReady: true,
      lastAppliedScrollKey: poolRebuilt.nextAppliedScrollKey,
    });
    expect(nextNonce).toEqual({
      nextAppliedScrollKey: "src/main.rs:2:42",
      scrollTarget: { id: "file:src/main.rs", lineNumber: 42 },
    });

    // 6. Rendered Markdown preview (`codeTargetPath: null`) clears state safely.
    const renderedMd = resolvePendingPreviewLineScroll({
      codeTargetPath: null,
      targetLineNumber: 42,
      targetLineNonce: 2,
      viewerReady: true,
      lastAppliedScrollKey: nextNonce.nextAppliedScrollKey,
    });
    expect(renderedMd).toEqual({
      nextAppliedScrollKey: null,
      scrollTarget: null,
    });
  });

  test("preserves non-UTF-8 encoding metadata across code, markdown, and svg previews while defaulting UTF-8 to null", () => {
    const gbkCode = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "legacy/notes.txt",
      content: "中文内容\n",
      byteLength: 9,
      lineCount: 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "txt",
      contentSha256: null,
      modifiedUnixMs: 1_700_000_000_000,
      editable: false,
      encoding: "GBK",
    });
    expect(gbkCode.kind).toBe("code");
    if (gbkCode.kind === "code") {
      expect(gbkCode.encoding).toBe("GBK");
      expect(gbkCode.editable).toBe(false);
    }

    const latinMd = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "legacy/README.md",
      content: "# Café\n",
      byteLength: 7,
      lineCount: 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "md",
      contentSha256: null,
      modifiedUnixMs: 1_700_000_000_000,
      editable: false,
      encoding: "windows-1252",
    });
    expect(latinMd.kind).toBe("markdown");
    if (latinMd.kind === "markdown") {
      expect(latinMd.encoding).toBe("windows-1252");
    }

    const utf8Code = classifyWorkspaceFilePreview({
      kind: "text",
      relativePath: "src/utf8.ts",
      content: "export const ok = true;\n",
      byteLength: 24,
      lineCount: 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "ts",
      ...BASE_TEXT_META,
    });
    expect(utf8Code.kind).toBe("code");
    if (utf8Code.kind === "code") {
      expect(utf8Code.encoding).toBeNull();
    }
  });
});
