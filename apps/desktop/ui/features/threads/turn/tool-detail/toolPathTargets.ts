/**
 * Pure extractor resolving clickable workspace file targets (and optional read line offsets)
 * from `file_read` and `file_change` tool call rows, handling JSON arrays, `{ changes: [...] }`,
 * truncated `>4 KiB` preview JSON strings, and title fallbacks.
 */

import {
  extractNonCommandDetailSummary,
  firstInputString,
  type ToolCallTurnItem,
  tryParseInputRecord,
} from "@/features/threads/turn/turnWorkModel";
import {
  resolveWorkspaceMarkdownTarget,
  type WorkspaceMarkdownTarget,
} from "@/lib/markdown-links";

export interface ToolPrimaryWorkspaceTarget {
  target: WorkspaceMarkdownTarget;
  preferChangesDiff: boolean;
}

const TOOL_FILE_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "notebook_path",
] as const;

const TRUNCATED_JSON_PATH_PATTERN =
  /"(?:file_path|filePath|path|target_file|notebook_path)"\s*:\s*"((?:\\.|[^"\\])+)"/;

// Returns the first positive integer matching one of the candidate property keys.
function readPositiveLine(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      return value;
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const parsed = Number.parseInt(value.trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

// Recovers the first quoted file-path value from a truncated JSON input preview.
function extractPathFromTruncatedJson(raw: string | null): string | null {
  if (!raw) return null;
  const match = TRUNCATED_JSON_PATH_PATTERN.exec(raw);
  if (!match?.[1]) return null;
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`);
    return typeof decoded === "string" && decoded.trim().length > 0
      ? decoded.trim()
      : null;
  } catch {
    return null;
  }
}

// Resolves a primary clickable workspace file target for `file_read` or `file_change` tool rows.
export function resolveToolPrimaryWorkspaceTarget(
  item: ToolCallTurnItem,
  executionPath: string | null | undefined,
  fullInputOverride?: string | null,
): ToolPrimaryWorkspaceTarget | null {
  if (
    !executionPath ||
    (item.toolKind !== "file_read" && item.toolKind !== "file_change")
  ) {
    return null;
  }
  const rawInput = fullInputOverride ?? item.input;
  const inputRecord = tryParseInputRecord(rawInput);
  let rawPath: string | null = null;

  if (item.toolKind === "file_change") {
    rawPath =
      extractNonCommandDetailSummary("file_change", rawInput).fileChanges[0]
        ?.path ?? null;
  }
  if (!rawPath) {
    rawPath =
      firstInputString(inputRecord, TOOL_FILE_PATH_KEYS) ??
      extractPathFromTruncatedJson(rawInput);
  }

  let target = rawPath
    ? resolveWorkspaceMarkdownTarget(rawPath, executionPath)
    : null;
  if (!target?.relativePath || target.explicitDirectory) {
    const titleCandidate = resolveWorkspaceMarkdownTarget(
      item.title,
      executionPath,
    );
    target =
      titleCandidate?.relativePath && !titleCandidate.explicitDirectory
        ? titleCandidate
        : null;
  }
  if (!target?.relativePath || target.explicitDirectory) {
    return null;
  }

  if (item.toolKind === "file_read" && target.line === undefined) {
    const line = readPositiveLine(inputRecord, [
      "offset",
      "start_line",
      "line",
    ]);
    if (line !== undefined) {
      return {
        target: { ...target, line },
        preferChangesDiff: false,
      };
    }
  }

  return {
    target,
    preferChangesDiff: item.toolKind === "file_change",
  };
}
