/**
 * Pure conflict-diff model powering the inline `@pierre/diffs` `<CodeView>` comparison
 * between the authoritative disk version and the user's unsaved editor buffer.
 * Routes binary, oversized (>2 MiB), identical-text, and full-context text diffs cleanly,
 * and formats a unified fallback patch from `FileDiffMetadata` for non-worker/SSR fallbacks.
 */

import type { WorkspaceLineEnding } from "@pamu/contracts";
import { type FileDiffMetadata, parseDiffFromFile } from "@pierre/diffs";
import {
  countDiffLines,
  fnv1a32,
  HIGH_LINE_COUNT_THRESHOLD,
  resolveCodeViewTokenizeMaxLength,
} from "@/components/code-view/codeViewModel";
import type { FileTabConflictState } from "../file-editor/fileEditorModel";

export type ClassifiedConflictDiff =
  | {
      kind: "binary";
      relativePath: string;
      byteLength: number;
    }
  | {
      kind: "too_large";
      relativePath: string;
      byteLength: number;
      limitBytes: number;
    }
  | {
      kind: "identical";
      relativePath: string;
      lineEndingDiffers: boolean;
      bomDiffers: boolean;
    }
  | {
      kind: "code_diff";
      relativePath: string;
      fileDiff: FileDiffMetadata;
      fallbackPatch: string;
      totalLines: number;
      highLineMode: boolean;
    };

// Strips a single trailing LF or CRLF from a line stored in `@pierre/diffs` line arrays.
function stripTrailingNewline(line: string): string {
  if (line.endsWith("\r\n")) return line.slice(0, -2);
  if (line.endsWith("\n")) return line.slice(0, -1);
  return line;
}

// Formats a readable unified diff fallback string directly from parsed `@pierre/diffs` hunks.
function formatFallbackUnifiedPatch(
  relativePath: string,
  fileDiff: FileDiffMetadata,
): string {
  const lines: string[] = [
    `--- disk/${relativePath}`,
    `+++ unsaved/${relativePath}`,
  ];
  for (const hunk of fileDiff.hunks) {
    lines.push(
      hunk.hunkSpecs ??
        `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`,
    );
    for (const block of hunk.hunkContent) {
      if (block.type === "context") {
        for (let i = 0; i < block.lines; i += 1) {
          const text =
            fileDiff.additionLines[block.additionLineIndex + i] ?? "";
          lines.push(` ${stripTrailingNewline(text)}`);
        }
      } else {
        for (let i = 0; i < block.deletions; i += 1) {
          const text =
            fileDiff.deletionLines[block.deletionLineIndex + i] ?? "";
          lines.push(`-${stripTrailingNewline(text)}`);
        }
        for (let i = 0; i < block.additions; i += 1) {
          const text =
            fileDiff.additionLines[block.additionLineIndex + i] ?? "";
          lines.push(`+${stripTrailingNewline(text)}`);
        }
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

// Classifies a tab's active disk conflict against the user's unsaved buffer into a renderable diff model.
export function buildConflictDiffModel(params: {
  relativePath: string;
  conflict: FileTabConflictState;
  draftContent: string;
  baseHasUtf8Bom?: boolean;
  baseLineEnding?: WorkspaceLineEnding;
  highLineThreshold?: number;
}): ClassifiedConflictDiff {
  const {
    relativePath,
    conflict,
    draftContent,
    baseHasUtf8Bom,
    baseLineEnding,
    highLineThreshold = HIGH_LINE_COUNT_THRESHOLD,
  } = params;

  if (conflict.diskContent.kind === "binary") {
    return {
      kind: "binary",
      relativePath,
      byteLength: conflict.currentByteLength,
    };
  }

  if (conflict.diskContent.kind === "too_large") {
    return {
      kind: "too_large",
      relativePath,
      byteLength: conflict.currentByteLength,
      limitBytes: conflict.diskContent.limitBytes,
    };
  }

  const diskText = conflict.diskContent.content;
  const lineEndingDiffers =
    baseLineEnding !== undefined &&
    conflict.diskContent.lineEnding !== baseLineEnding;
  const bomDiffers =
    baseHasUtf8Bom !== undefined &&
    conflict.diskContent.hasUtf8Bom !== baseHasUtf8Bom;

  if (diskText === draftContent) {
    return {
      kind: "identical",
      relativePath,
      lineEndingDiffers,
      bomDiffers,
    };
  }

  const oldHash = fnv1a32(
    `${relativePath}\u0000conflict-disk\u0000${diskText}`,
  ).toString(36);
  const newHash = fnv1a32(
    `${relativePath}\u0000conflict-local\u0000${draftContent}`,
  ).toString(36);
  const fileDiff = parseDiffFromFile(
    {
      name: relativePath,
      contents: diskText,
      cacheKey: `conflict:disk:${relativePath}:${diskText.length}:${oldHash}`,
    },
    {
      name: relativePath,
      contents: draftContent,
      cacheKey: `conflict:local:${relativePath}:${draftContent.length}:${newHash}`,
    },
  );

  if (fileDiff.hunks.length === 0) {
    return {
      kind: "identical",
      relativePath,
      lineEndingDiffers,
      bomDiffers,
    };
  }

  const totalLines = countDiffLines(fileDiff);
  const highLineMode =
    resolveCodeViewTokenizeMaxLength(totalLines, highLineThreshold) === 0;

  return {
    kind: "code_diff",
    relativePath,
    fileDiff,
    fallbackPatch: formatFallbackUnifiedPatch(relativePath, fileDiff),
    totalLines,
    highLineMode,
  };
}
