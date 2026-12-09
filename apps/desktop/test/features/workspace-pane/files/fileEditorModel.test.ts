/**
 * Unit tests for workspace file edit eligibility (2 MiB cap, Markdown/SVG source-mode gate,
 * binary/image/truncated exclusions), UTF-8 byte sizing, line-ending equality, and save error ID parsing.
 */
import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
} from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  areEditorContentsEquivalent,
  classifyPreviewPathChangeError,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
  measureUtf8ByteLength,
  parseFileSaveError,
} from "@/features/workspace-pane/file-editor/fileEditorModel";
import i18n from "@/i18n";

const BASE_TEXT_META = {
  revision: "a".repeat(64),
  modifiedUnixMs: 1_700_000_000_000,
  hasUtf8Bom: false,
  lineEnding: "lf" as const,
};

function makeTextPreview(
  overrides?: Partial<Extract<WorkspaceFilePreview, { kind: "text" }>>,
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  return {
    kind: "text",
    relativePath: "src/app.ts",
    content: "export const ok = true;\n",
    byteLength: 24,
    lineCount: 1,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: "ts",
    ...BASE_TEXT_META,
    ...overrides,
  };
}

describe("fileEditorModel", () => {
  test("exports the per-execution-root explicit capacity upper bounds", () => {
    expect(MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT).toBe(16);
    expect(MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT).toBe(
      16 * 1024 * 1024,
    );
    expect(WORKSPACE_EDIT_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  test("permits editing UTF-8 text files up to exact 2 MiB and blocks 2 MiB + 1 byte", () => {
    const exactLimit = makeTextPreview({
      relativePath: "src/exact-2m.ts",
      byteLength: WORKSPACE_EDIT_MAX_BYTES,
    });
    expect(getFileEditEligibility(exactLimit, "source")).toEqual({
      editable: true,
    });
    expect(getFileEditEligibility(exactLimit, "rendered")).toEqual({
      editable: true,
    });

    const overLimit = makeTextPreview({
      relativePath: "src/over-2m.ts",
      byteLength: WORKSPACE_EDIT_MAX_BYTES + 1,
    });
    expect(getFileEditEligibility(overLimit, "source")).toEqual({
      editable: false,
      reason: "exceeds_edit_limit",
    });
  });

  test("requires source view mode before editing Markdown and SVG files", () => {
    const markdown = makeTextPreview({
      relativePath: "docs/README.md",
      extension: "md",
      content: "# Pamu\n",
      byteLength: 7,
    });
    expect(getFileEditEligibility(markdown, "rendered")).toEqual({
      editable: false,
      reason: "rendered_mode",
    });
    expect(getFileEditEligibility(markdown, "source")).toEqual({
      editable: true,
    });

    const svg = makeTextPreview({
      relativePath: "assets/icon.svg",
      extension: "svg",
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      byteLength: 45,
    });
    expect(getFileEditEligibility(svg, "rendered")).toEqual({
      editable: false,
      reason: "rendered_mode",
    });
    expect(getFileEditEligibility(svg, "source")).toEqual({
      editable: true,
    });
  });

  test("rejects truncated text, missing revision, binary, raster image, and oversized image previews", () => {
    expect(getFileEditEligibility(null, "source")).toEqual({
      editable: false,
      reason: "no_preview",
    });

    expect(
      getFileEditEligibility(
        makeTextPreview({ truncated: true, revision: null }),
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "truncated",
    });

    expect(
      getFileEditEligibility(makeTextPreview({ revision: null }), "source"),
    ).toEqual({
      editable: false,
      reason: "missing_revision",
    });

    expect(
      getFileEditEligibility(
        {
          kind: "binary",
          relativePath: "bin/app.wasm",
          byteLength: 1024,
          extension: "wasm",
          mimeType: "application/wasm",
        },
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "binary",
    });

    expect(
      getFileEditEligibility(
        {
          kind: "image",
          relativePath: "assets/logo.png",
          mimeType: "image/png",
          byteLength: 512,
          dataBase64: "iVBORw0KGgo=",
        },
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "image",
    });

    expect(
      getFileEditEligibility(
        {
          kind: "too_large_image",
          relativePath: "assets/huge.png",
          mimeType: "image/png",
          byteLength: WORKSPACE_PREVIEW_MAX_BYTES + 1,
          limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
        },
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "too_large_image",
    });
  });

  test("measures UTF-8 byte lengths accurately including multibyte CJK text and normalizes line-ending comparisons", () => {
    expect(measureUtf8ByteLength("abc")).toBe(3);
    expect(measureUtf8ByteLength("你好")).toBe(6);
    expect(areEditorContentsEquivalent("a\r\nb\r\n", "a\nb\n")).toBe(true);
    expect(areEditorContentsEquivalent("a\nb\n", "a\nc\n")).toBe(false);
  });

  test("extracts traceable Pamu Error IDs, typed failure codes, localized messages, and strips workspace paths from save errors", async () => {
    await i18n.changeLanguage("en-US");
    const parsed = parseFileSaveError(
      new CommandFailure({
        code: "workspace_file_too_large",
        errorId: "550e8400-e29b-41d4-a716-446655440000",
        message: "单文件编辑保存超过 2 MiB 上限",
      }),
      "D:\\Project\\Pamu",
    );
    expect(parsed.code).toBe("workspace_file_too_large");
    expect(parsed.errorId).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(parsed.message).toContain("2 MiB");
    expect(parsed.message).not.toContain(
      "550e8400-e29b-41d4-a716-446655440000",
    );

    const leakedPathErr = parseFileSaveError(
      new CommandFailure({
        code: "io_error",
        errorId: "550e8400-e29b-41d4-a716-446655440000",
        message: "Failed writing D:\\Project\\Pamu\\src\\big.ts",
      }),
      "D:\\Project\\Pamu",
    );
    expect(leakedPathErr.code).toBe("io_error");
    expect(leakedPathErr.message).not.toContain("D:\\Project\\Pamu");
    await i18n.changeLanguage("zh-CN");

    const plain = parseFileSaveError(new Error("Permission denied"));
    expect(plain.errorId).toBeNull();
    expect(plain.code).toBeNull();
    expect(plain.message).toBe("Permission denied");
  });

  test("classifies preview path-change errors strictly via typed CommandFailureCode", () => {
    expect(
      classifyPreviewPathChangeError(
        new CommandFailure({
          code: "workspace_path_not_file",
          errorId: "12345678",
          message: "目标路径不是文件",
        }),
      ),
    ).toBe("replaced_by_directory");
    expect(
      classifyPreviewPathChangeError(
        new CommandFailure({
          code: "workspace_entry_not_found",
          message: "找不到指定的工作区文件或目录",
        }),
      ),
    ).toBe("deleted");
    // Uncoded prose must not be heuristically misclassified as a path change.
    expect(
      classifyPreviewPathChangeError(new Error("目标路径不是文件")),
    ).toBeNull();
    expect(
      classifyPreviewPathChangeError(new Error("Permission denied")),
    ).toBeNull();
  });
});
