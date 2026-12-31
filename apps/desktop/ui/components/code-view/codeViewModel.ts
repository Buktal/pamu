/**
 * Pure model utilities for the unified `@pierre/diffs` `<CodeView>` wrapper and worker pool.
 * Handles high-line syntax-highlighting cutoffs, FNV-1a content-version hashing, unified patch parsing
 * with graceful raw fallback, worker pool sizing, and Light/Dark theme name resolution.
 */
import {
  type CodeViewDiffItem,
  type CodeViewFileItem,
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type LineAnnotation,
  parsePatchFiles,
  type SupportedLanguages,
} from "@pierre/diffs";
import { clamp } from "es-toolkit";
import type { DiffLineComment, DiffLineRange } from "@/lib/diff-comments";
import type { ResolvedThemeMode } from "@/lib/theme";
import { SHARED_CODE_THEMES } from "./shikiCatalog";

/** Line-count ceiling above which syntax highlighting switches off (`tokenizeMaxLength: 0`) to keep virtualization smooth. */
export const HIGH_LINE_COUNT_THRESHOLD = 5_000;

/** Maximum character length per line tokenized by the `highlights` worker pool. */
export const CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH = 1_000;

/** Idle teardown timeout (ms) before releasing an unused shared diff worker pool. */
export const DIFF_WORKER_IDLE_TTL_MS = 30_000;

/** Preferred WASM lexical highlighter validated for fast low-memory code and diff rendering. */
export const PREFERRED_CODE_HIGHLIGHTER = "highlights" as const;

/** Shared Light/Dark theme names aligned across `@pierre/diffs` CodeView and Markdown code blocks. */
export const CODE_VIEW_THEME_NAMES = SHARED_CODE_THEMES;

export type CodeViewThemeName =
  (typeof CODE_VIEW_THEME_NAMES)[keyof typeof CODE_VIEW_THEME_NAMES];

export type ParsedCodeViewPatch =
  | {
      kind: "files";
      files: FileDiffMetadata[];
    }
  | {
      kind: "raw";
      text: string;
      reason: "empty" | "unsupported" | "parse-error";
    };

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

// Resolves the `@pierre/diffs` theme name corresponding to Pamu's active Light or Dark appearance.
export function resolveCodeViewThemeName(
  mode: ResolvedThemeMode,
): CodeViewThemeName {
  return CODE_VIEW_THEME_NAMES[mode];
}

// Clamps the worker pool size to `[2, 6]` from half the reported logical CPU count.
export function resolveDiffWorkerPoolSize(
  hardwareConcurrency?: number,
): number {
  const rawCores =
    hardwareConcurrency ??
    (typeof navigator === "undefined" ? 4 : navigator.hardwareConcurrency || 4);
  const cores = Math.max(1, Math.floor(rawCores));
  return clamp(Math.floor(cores / 2), 2, 6);
}

// Returns `0` when a file or diff exceeds the high-line threshold so syntax highlighting turns off cleanly.
export function resolveCodeViewTokenizeMaxLength(
  lineCount: number,
  threshold: number = HIGH_LINE_COUNT_THRESHOLD,
): number | undefined {
  return lineCount > threshold ? 0 : undefined;
}

// Counts logical text lines without allocating an intermediate split array.
export function countTextLines(content: string): number {
  if (content.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  if (content.charCodeAt(content.length - 1) === 10) {
    lines -= 1;
  }
  return Math.max(1, lines);
}

// Computes the effective rendered line count of one parsed file diff for high-line threshold checks.
export function countDiffLines(fileDiff: FileDiffMetadata): number {
  return Math.max(
    fileDiff.unifiedLineCount,
    fileDiff.splitLineCount,
    fileDiff.additionLines.length + fileDiff.deletionLines.length,
  );
}

// Computes a fast deterministic 32-bit FNV-1a hash for content version and cache-key derivation.
export function fnv1a32(
  input: string,
  seed: number = FNV_OFFSET_BASIS_32,
  multiplier: number = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

// Builds a collision-resistant cache key prefix for one raw patch string.
function buildPatchCacheKey(patch: string, scope: string): string {
  const primary = fnv1a32(patch, FNV_OFFSET_BASIS_32, FNV_PRIME_32).toString(
    36,
  );
  const secondary = fnv1a32(
    patch,
    SECONDARY_HASH_SEED,
    SECONDARY_HASH_MULTIPLIER,
  ).toString(36);
  return `${scope}:${patch.length}:${primary}:${secondary}`;
}

/** Metadata rendered as an inline review annotation card beneath a target file line. */
export interface CodeViewReviewAnnotation {
  id: string;
  rangeLabel: string;
  title: string;
  body: string;
  priority?: 0 | 1 | 2 | 3;
  onDismiss?: () => void;
}

/** Discriminated metadata payload rendered beneath a diff line (saved comment or inline editor). */
export type CodeViewDiffAnnotation =
  | {
      kind: "comment";
      comment: DiffLineComment;
    }
  | {
      kind: "editor";
      id: string;
      filePath: string;
      range: DiffLineRange;
      initialBody: string;
      editingCommentId: string | null;
      focusNonce?: number;
    };

// Returns subtle semantic styling for inline review severity badges (P0..P3).
export function codeCommentPriorityBadgeClass(
  priority: 0 | 1 | 2 | 3 | undefined,
): string {
  if (priority === 0) {
    return "border-destructive/35 bg-destructive-surface text-destructive-surface-foreground";
  }
  if (priority === 1) {
    return "border-warning/35 bg-warning-surface text-warning-surface-foreground";
  }
  return "border-border bg-surface text-muted-foreground";
}

// Builds one controlled `CodeViewFileItem` with deterministic cache key, version hash, and optional annotations.
export function buildFileCodeViewItem<LAnnotation = undefined>(params: {
  id?: string;
  path: string;
  content: string;
  lang?: SupportedLanguages;
  lineAnnotations?: LineAnnotation<LAnnotation>[];
}): CodeViewFileItem<LAnnotation> {
  const annotationKey = params.lineAnnotations
    ? params.lineAnnotations
        .map((entry) => `${entry.lineNumber}:${JSON.stringify(entry.metadata)}`)
        .join("|")
    : "";
  const version = fnv1a32(
    `${params.path}\u0000${params.content}\u0000${annotationKey}`,
  );
  const cacheKey = `file:${params.path}:${params.content.length}:${fnv1a32(params.content).toString(36)}`;
  return {
    id: params.id ?? `file:${params.path}`,
    type: "file",
    version,
    file: {
      name: params.path,
      contents: params.content,
      cacheKey,
      ...(params.lang ? { lang: params.lang } : {}),
    },
    ...(params.lineAnnotations && params.lineAnnotations.length > 0
      ? { lineAnnotations: params.lineAnnotations }
      : {}),
  };
}

// Serializes diff annotation identity into a deterministic version fragment.
function serializeDiffAnnotationsKey<LAnnotation>(
  annotations?: readonly DiffLineAnnotation<LAnnotation>[],
): string {
  if (!annotations || annotations.length === 0) return "";
  return annotations
    .map(
      (entry) =>
        `${entry.side}:${entry.lineNumber}:${JSON.stringify(entry.metadata)}`,
    )
    .join("|");
}

// Builds the deterministic `CodeViewDiffItem.id` used by both item assembly and `CodeViewHandle.scrollTo`.
export function buildDiffCodeViewItemId(
  fileDiff: FileDiffMetadata,
  index: number,
): string {
  const fileName = fileDiff.name || fileDiff.prevName || `diff-${index}`;
  return `diff:${index}:${fileDiff.prevName ?? ""}:${fileName}`;
}

// Builds one controlled `CodeViewDiffItem` with a deterministic content version hash and optional line annotations.
export function buildDiffCodeViewItem<LAnnotation = undefined>(
  fileDiff: FileDiffMetadata,
  index: number,
  annotations?: readonly DiffLineAnnotation<LAnnotation>[],
): CodeViewDiffItem<LAnnotation> {
  const fileName = fileDiff.name || fileDiff.prevName || `diff-${index}`;
  const annotationKey = serializeDiffAnnotationsKey(annotations);
  const version = fnv1a32(
    `${fileName}\u0000${fileDiff.prevName ?? ""}\u0000${fileDiff.type}\u0000${fileDiff.unifiedLineCount}\u0000${fileDiff.splitLineCount}\u0000${fileDiff.additionCharacterCount}\u0000${fileDiff.deletionCharacterCount}\u0000${fileDiff.cacheKey ?? ""}\u0000${annotationKey}`,
  );
  return {
    id: buildDiffCodeViewItemId(fileDiff, index),
    type: "diff",
    version,
    fileDiff,
    ...(annotations && annotations.length > 0
      ? { annotations: [...annotations] }
      : {}),
  };
}

// Parses a unified Git patch string into `@pierre/diffs` `FileDiffMetadata[]` or falls back to raw text safely.
export function parsePatchForCodeView(
  patch: string,
  cacheScope = "pamu-diff",
): ParsedCodeViewPatch {
  if (!patch.trim()) {
    return { kind: "raw", text: patch, reason: "empty" };
  }
  try {
    const parsedPatches = parsePatchFiles(patch, {
      cacheKeyPrefix: buildPatchCacheKey(patch, cacheScope),
    });
    const files = parsedPatches.flatMap((entry) => entry.files);
    if (files.length === 0) {
      return { kind: "raw", text: patch, reason: "unsupported" };
    }
    return { kind: "files", files };
  } catch {
    return { kind: "raw", text: patch, reason: "parse-error" };
  }
}
