/**
 * Pure domain utilities for local Git change presentation, workspace file-tree status projection,
 * active write-lease detection, and unified `<CodeView>` diff classification (including context expansion,
 * high-line plain-text degradation, unparseable patch fallback, >8 MiB truncation, and binary diffs).
 */

import type {
  GitChangeEntry,
  GitChangeKind,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
} from "@pamu/contracts";
import { type FileDiffMetadata, parseDiffFromFile } from "@pierre/diffs";
import { hasCommandFailureCode } from "@/agent/errors";
import { hasActiveTurn, type ThreadProjection } from "@/agent/projection";
import {
  countDiffLines,
  countTextLines,
  fnv1a32,
  HIGH_LINE_COUNT_THRESHOLD,
  parsePatchForCodeView,
  resolveCodeViewTokenizeMaxLength,
} from "@/components/code-view/codeViewModel";
import {
  type GitFileStatusKind,
  normalizeRelativePath,
} from "@/features/workspaces/workspacePath";
import {
  type ExecutionRootTarget,
  normalizeExecutionRootPathKey,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";

/** Bounded LRU capacity for cached single-file Git diffs inside renderer memory. */
export const MAX_CACHED_GIT_DIFFS = 48;

export type GitChangeSectionKind = "conflicted" | "modified" | "untracked";

export type GitChangeVirtualRow =
  | {
      kind: "section";
      id: string;
      section: GitChangeSectionKind;
      count: number;
    }
  | {
      kind: "entry";
      id: string;
      entry: GitChangeEntry;
      scope: GitDiffScope;
    };

export interface GitChangeBadgeMeta {
  letter: string;
  colorClass: string;
}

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

const FILE_STATUS_PRIORITY: Record<GitFileStatusKind, number> = {
  ignored: 0,
  untracked: 1,
  added: 2,
  modified: 3,
  deleted: 4,
  conflicted: 5,
};

// Maps a GitChangeKind from status snapshots to the file tree's semantic GitFileStatusKind.
function toTreeStatusKind(entry: GitChangeEntry): GitFileStatusKind {
  if (entry.conflicted || entry.kind === "conflicted") return "conflicted";
  if (entry.untracked || entry.kind === "untracked") return "untracked";
  if (entry.kind === "added") return "added";
  if (entry.kind === "deleted") return "deleted";
  return "modified";
}

// Groups unstaged entries into conflicted, modified, and untracked sections for flat virtualized rendering.
export function buildUnstagedChangeRows(
  entries: readonly GitChangeEntry[],
): GitChangeVirtualRow[] {
  const conflicted: GitChangeEntry[] = [];
  const modified: GitChangeEntry[] = [];
  const untracked: GitChangeEntry[] = [];

  for (const entry of entries) {
    if (entry.conflicted || entry.kind === "conflicted") {
      conflicted.push(entry);
    } else if (entry.untracked || entry.kind === "untracked") {
      untracked.push(entry);
    } else {
      modified.push(entry);
    }
  }

  const rows: GitChangeVirtualRow[] = [];
  const sections: Array<{
    section: GitChangeSectionKind;
    items: GitChangeEntry[];
  }> = [
    { section: "conflicted", items: conflicted },
    { section: "modified", items: modified },
    { section: "untracked", items: untracked },
  ];

  for (const group of sections) {
    if (group.items.length === 0) continue;
    rows.push({
      kind: "section",
      id: `section:${group.section}`,
      section: group.section,
      count: group.items.length,
    });
    for (const entry of group.items) {
      rows.push({
        kind: "entry",
        id: `unstaged:${entry.path}`,
        entry,
        scope: "unstaged",
      });
    }
  }

  return rows;
}

// Builds flat virtualized rows for staged index entries.
export function buildStagedChangeRows(
  entries: readonly GitChangeEntry[],
): GitChangeVirtualRow[] {
  return entries.map((entry) => ({
    kind: "entry",
    id: `staged:${entry.path}`,
    entry,
    scope: "staged",
  }));
}

// Projects a Git status snapshot into a workspace-relative path map for file-tree coloring.
export function projectGitStatusByPath(
  snapshot: GitStatusSnapshot | null,
): Map<string, GitFileStatusKind> {
  const result = new Map<string, GitFileStatusKind>();
  if (!snapshot?.summary.available) return result;

  const hasPrefix = Boolean(snapshot.summary.workspacePrefix);
  const allEntries = [...snapshot.staged, ...snapshot.unstaged];
  for (const entry of allEntries) {
    const rawRelative = hasPrefix
      ? entry.workspaceRelativePath
      : (entry.workspaceRelativePath ?? entry.path);
    if (!rawRelative) continue;
    const key = normalizeRelativePath(rawRelative);
    if (!key) continue;

    const nextStatus = toTreeStatusKind(entry);
    const existing = result.get(key);
    if (
      !existing ||
      FILE_STATUS_PRIORITY[nextStatus] > FILE_STATUS_PRIORITY[existing]
    ) {
      result.set(key, nextStatus);
    }
  }

  return result;
}

// Splits a POSIX change path into its prominent file name and optional muted parent directory.
export function splitChangePath(path: string): {
  fileName: string;
  parentDir: string | null;
} {
  const clean = normalizeRelativePath(path);
  const slash = clean.lastIndexOf("/");
  if (slash === -1) {
    return { fileName: clean || path, parentDir: null };
  }
  return {
    fileName: clean.slice(slash + 1),
    parentDir: clean.slice(0, slash) || null,
  };
}

// Returns the compact single-letter Git badge and semantic color token class for a change kind.
export function getGitChangeBadgeMeta(kind: GitChangeKind): GitChangeBadgeMeta {
  switch (kind) {
    case "added":
      return { letter: "A", colorClass: "text-git-added" };
    case "deleted":
      return { letter: "D", colorClass: "text-git-deleted" };
    case "renamed":
      return { letter: "R", colorClass: "text-git-modified" };
    case "untracked":
      return { letter: "U", colorClass: "text-git-added" };
    case "conflicted":
      return { letter: "!", colorClass: "text-git-deleted" };
    default:
      return { letter: "M", colorClass: "text-git-modified" };
  }
}

// Builds a deterministic cache key scoped to execution root, revision, diff scope, and file path.
export function buildGitDiffCacheKey(params: {
  rootKey: string;
  revision: number;
  scope: GitDiffScope;
  path: string;
}): string {
  return `${params.rootKey}:${params.revision}:${params.scope}:${params.path}`;
}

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

// Checks whether any cached thread projection holds an active mutating turn targeting the exact execution root.
export function hasActiveMutatingTurnForExecutionRoot(
  projections: Readonly<Record<string, ThreadProjection>>,
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "executionRootKey"
  > | null,
): boolean {
  if (!executionRoot) return false;
  const targetWorktree = normalizeWorktreePath(executionRoot.worktreePath);
  const targetExecKey = executionRoot.executionRootKey.trim()
    ? normalizeExecutionRootPathKey(executionRoot.executionRootKey)
    : targetWorktree
      ? normalizeExecutionRootPathKey(targetWorktree)
      : "";

  for (const projection of Object.values(projections)) {
    const snapshot = projection.snapshot;
    if (!snapshot) continue;
    if (snapshot.thread.permissionMode === "read_only") continue;

    const threadWorktree = normalizeWorktreePath(snapshot.thread.worktreePath);
    const threadExecKey = normalizeExecutionRootPathKey(
      resolveThreadExecutionPath(snapshot.thread),
    );

    let sameExecutionRoot = false;
    if (targetWorktree === null && threadWorktree === null) {
      // Main-root turns match either by workspace ID or by physical main directory path.
      sameExecutionRoot =
        snapshot.thread.workspaceId === executionRoot.workspaceId ||
        (Boolean(targetExecKey) && threadExecKey === targetExecKey);
    } else if (targetWorktree !== null && threadWorktree !== null) {
      // Worktree turns match strictly by normalized physical execution root path.
      sameExecutionRoot =
        (Boolean(targetExecKey) && threadExecKey === targetExecKey) ||
        normalizeExecutionRootPathKey(threadWorktree) ===
          normalizeExecutionRootPathKey(targetWorktree);
    } else {
      // Main-root vs worktree turns only collide if both resolve to the exact same physical path.
      sameExecutionRoot =
        Boolean(targetExecKey) && threadExecKey === targetExecKey;
    }

    if (!sameExecutionRoot) continue;
    if (hasActiveTurn(snapshot)) {
      return true;
    }
  }
  return false;
}

// Detects whether an error returned by the host carries the structured workspace write-lease busy code.
export function isWriteLeaseBusyError(error: unknown): boolean {
  return hasCommandFailureCode(error, "git_write_lease_busy");
}
