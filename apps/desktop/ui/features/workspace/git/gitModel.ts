/**
 * Pure domain utilities for local Git change presentation, workspace file-tree status projection,
 * and active write-lease detection.
 */

import type {
  GitChangeEntry,
  GitChangeKind,
  GitDiffScope,
  GitStatusSnapshot,
} from "@pamu/contracts";
import { hasCommandFailureCode } from "@/agent/errors";
import {
  deriveAllActiveMutatingExecutionRoots,
  matchesActiveMutatingExecutionRoot,
  type ThreadProjection,
} from "@/agent/projection";
import {
  type ExecutionRootTarget,
  type GitFileStatusKind,
  normalizeRelativePath,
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

// Checks whether any cached thread projection holds an active mutating turn targeting the exact execution root.
export function hasActiveMutatingTurnForExecutionRoot(
  projections: Readonly<Record<string, ThreadProjection>>,
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "executionRootKey"
  > | null,
): boolean {
  return matchesActiveMutatingExecutionRoot(
    deriveAllActiveMutatingExecutionRoots(projections),
    executionRoot,
  );
}

// Detects whether an error returned by the host carries the structured workspace write-lease busy code.
export function isWriteLeaseBusyError(error: unknown): boolean {
  return hasCommandFailureCode(error, "git_write_lease_busy");
}
