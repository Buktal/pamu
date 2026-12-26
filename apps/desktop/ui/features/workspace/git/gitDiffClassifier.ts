/**
 * Pure Git diff classifier that converts backend `GitDiffResult` payloads into `<CodeView>`
 * rendering routes (full-context diff via `@pierre/diffs`, raw patch fallback, high-line plain text,
 * truncated preview, empty, or binary). Lives in its own module so `@pierre/diffs` stays isolated
 * inside the lazy diff viewer chunk rather than entering the main bundle through `gitModel.ts`.
 */
import type { GitDiffResult, GitDiffScope } from "@pamu/contracts";
import { type FileDiffMetadata, parseDiffFromFile } from "@pierre/diffs";
import {
  countDiffLines,
  countTextLines,
  fnv1a32,
  HIGH_LINE_COUNT_THRESHOLD,
  parsePatchForCodeView,
  resolveCodeViewTokenizeMaxLength,
} from "@/components/code-view/codeViewModel";

export type ClassifiedGitDiff =
  | {
      kind: "binary";
      path: string;
      scope: GitDiffScope;
    }
  | {
      kind: "truncated";
      path: string;
      scope: GitDiffScope;
      previewText: string;
      byteLength: number;
      limitBytes: number;
    }
  | {
      kind: "empty";
      path: string;
      scope: GitDiffScope;
    }
  | {
      kind: "code_diff";
      path: string;
      scope: GitDiffScope;
      fileDiffs: FileDiffMetadata[];
      rawPatch: string;
      totalLines: number;
      highLineMode: boolean;
      supportsContextExpansion: boolean;
    }
  | {
      kind: "raw_fallback";
      path: string;
      scope: GitDiffScope;
      text: string;
      reason: "empty" | "unsupported" | "parse-error";
      totalLines: number;
    };

// Builds a full-context FileDiffMetadata via `@pierre/diffs` when both before/after file contents are available.
function buildFullContextDiff(diff: GitDiffResult): FileDiffMetadata | null {
  if (diff.oldContent === null || diff.newContent === null) {
    return null;
  }
  try {
    const oldHash = fnv1a32(
      `${diff.path}\u0000old\u0000${diff.oldContent}`,
    ).toString(36);
    const newHash = fnv1a32(
      `${diff.path}\u0000new\u0000${diff.newContent}`,
    ).toString(36);
    const metadata = parseDiffFromFile(
      {
        name: diff.path,
        contents: diff.oldContent,
        cacheKey: `git:${diff.scope}:old:${diff.path}:${diff.oldContent.length}:${oldHash}`,
      },
      {
        name: diff.path,
        contents: diff.newContent,
        cacheKey: `git:${diff.scope}:new:${diff.path}:${diff.newContent.length}:${newHash}`,
      },
    );
    if (metadata.hunks.length === 0 && diff.patch.trim().length > 0) {
      return null;
    }
    return metadata;
  } catch {
    return null;
  }
}

// Classifies a backend `GitDiffResult` into a concrete UI rendering route for `<GitDiffViewerPane>`.
export function classifyGitDiffView(
  diff: GitDiffResult,
  highLineThreshold: number = HIGH_LINE_COUNT_THRESHOLD,
): ClassifiedGitDiff {
  if (diff.isBinary) {
    return {
      kind: "binary",
      path: diff.path,
      scope: diff.scope,
    };
  }

  if (diff.truncated) {
    return {
      kind: "truncated",
      path: diff.path,
      scope: diff.scope,
      previewText: diff.patch,
      byteLength: diff.byteLength,
      limitBytes: diff.limitBytes,
    };
  }

  if (
    !diff.patch.trim() &&
    (diff.oldContent === null ||
      diff.newContent === null ||
      diff.oldContent === diff.newContent)
  ) {
    return {
      kind: "empty",
      path: diff.path,
      scope: diff.scope,
    };
  }

  // Prefer full-file context diff when both blobs are available so `<CodeView>` supports expanding context lines.
  const fullContextDiff = buildFullContextDiff(diff);
  if (fullContextDiff) {
    const totalLines = countDiffLines(fullContextDiff);
    const highLineMode =
      resolveCodeViewTokenizeMaxLength(totalLines, highLineThreshold) === 0;
    return {
      kind: "code_diff",
      path: diff.path,
      scope: diff.scope,
      fileDiffs: [fullContextDiff],
      rawPatch: diff.patch,
      totalLines,
      highLineMode,
      supportsContextExpansion: true,
    };
  }

  const parsed = parsePatchForCodeView(
    diff.patch,
    `git-${diff.scope}-${diff.path}`,
  );
  if (parsed.kind === "raw") {
    return {
      kind: "raw_fallback",
      path: diff.path,
      scope: diff.scope,
      text: parsed.text,
      reason: parsed.reason,
      totalLines: countTextLines(parsed.text),
    };
  }

  const totalLines = parsed.files.reduce(
    (sum, entry) => sum + countDiffLines(entry),
    0,
  );
  const highLineMode =
    resolveCodeViewTokenizeMaxLength(totalLines, highLineThreshold) === 0;

  return {
    kind: "code_diff",
    path: diff.path,
    scope: diff.scope,
    fileDiffs: parsed.files,
    rawPatch: diff.patch,
    totalLines,
    highLineMode,
    supportsContextExpansion: false,
  };
}
