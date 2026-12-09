/**
 * Unit tests for the conflict diff model (`fileConflictDiff.ts`), powered by `@pierre/diffs`
 * `parseDiffFromFile`: verifies text diffs (disk vs local unsaved edits), unified fallback patches,
 * binary/too-large graceful fallbacks, and identical-text detection.
 */
import { describe, expect, test } from "bun:test";
import { WORKSPACE_EDIT_MAX_BYTES } from "@pamu/contracts";
import type { FileTabConflictState } from "@/features/workspace-pane/file-editor/fileEditorModel";
import { buildConflictDiffModel } from "@/features/workspace-pane/unsaved-guard/fileConflictDiff";

function makeConflict(
  diskContent: FileTabConflictState["diskContent"],
  overrides?: Partial<FileTabConflictState>,
): FileTabConflictState {
  return {
    currentRevision: "rev-disk-2",
    currentByteLength: 64,
    currentModifiedUnixMs: 1_700_000_001_000,
    diskContent,
    detectedAt: 1_700_000_001_000,
    showingDiff: true,
    ...overrides,
  };
}

describe("fileConflictDiff", () => {
  test("builds a @pierre/diffs FileDiffMetadata and unified fallback patch comparing disk vs local unsaved text", () => {
    const result = buildConflictDiffModel({
      relativePath: "src/app.ts",
      conflict: makeConflict({
        kind: "text",
        content: "const mode = 'agent';\nconst keep = true;\n",
        hasUtf8Bom: false,
        lineEnding: "lf",
      }),
      draftContent: "const mode = 'user';\nconst keep = true;\n",
    });

    expect(result.kind).toBe("code_diff");
    if (result.kind !== "code_diff") return;
    expect(result.fileDiff.name).toBe("src/app.ts");
    expect(result.fileDiff.hunks.length).toBeGreaterThan(0);
    expect(result.fallbackPatch).toContain("-const mode = 'agent';");
    expect(result.fallbackPatch).toContain("+const mode = 'user';");
  });

  test("classifies binary and too_large disk conflicts with explicit fallback metadata", () => {
    const binary = buildConflictDiffModel({
      relativePath: "assets/data.bin",
      conflict: makeConflict({ kind: "binary" }, { currentByteLength: 4096 }),
      draftContent: "local text\n",
    });
    expect(binary).toEqual({
      kind: "binary",
      relativePath: "assets/data.bin",
      byteLength: 4096,
    });

    const tooLarge = buildConflictDiffModel({
      relativePath: "logs/big.log",
      conflict: makeConflict(
        { kind: "too_large", limitBytes: WORKSPACE_EDIT_MAX_BYTES },
        { currentByteLength: WORKSPACE_EDIT_MAX_BYTES + 128 },
      ),
      draftContent: "local text\n",
    });
    expect(tooLarge).toEqual({
      kind: "too_large",
      relativePath: "logs/big.log",
      byteLength: WORKSPACE_EDIT_MAX_BYTES + 128,
      limitBytes: WORKSPACE_EDIT_MAX_BYTES,
    });
  });

  test("detects identical text when disk and local unsaved buffer match or differ only in metadata", () => {
    const identical = buildConflictDiffModel({
      relativePath: "src/same.ts",
      conflict: makeConflict({
        kind: "text",
        content: "export const ok = true;\n",
        hasUtf8Bom: true,
        lineEnding: "crlf",
      }),
      draftContent: "export const ok = true;\n",
      baseHasUtf8Bom: false,
      baseLineEnding: "lf",
    });

    expect(identical).toEqual({
      kind: "identical",
      relativePath: "src/same.ts",
      lineEndingDiffers: true,
      bomDiffers: true,
    });
  });
});
