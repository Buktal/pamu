/**
 * Pure formatting and grouping utilities for recent workspaces and their bound threads.
 * Kept React-free so sidebar filtering, grouping, and recency formatting remain directly testable.
 */
import {
  MAX_THREAD_TITLE_CHARS,
  type Thread,
  type Workspace,
} from "@pamu/contracts";
import { partition } from "es-toolkit";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import { fuzzyMatchText } from "@/lib/fuzzyFilter";
import { providerDisplayLabel } from "@/lib/providerDescriptors";

/** Number of unpinned threads shown by default per workspace before rendering the "Show more" control. */
export const DEFAULT_VISIBLE_UNPINNED_THREADS = 10;

/** Incremental number of additional unpinned threads revealed per "Show more" click. */
export const SHOW_MORE_THREADS_STEP = 10;

export interface WorkspaceThreadGroup {
  workspace: Workspace;
  threads: Thread[];
}

export interface GroupedWorkspaceView {
  groups: WorkspaceThreadGroup[];
  unmatchedThreads: Thread[];
}

// Sorts active threads pinned-first (most recently pinned first), then by most recently updated.
export function sortWorkspaceThreads(threads: readonly Thread[]): Thread[] {
  return [...threads].sort((a, b) => {
    const aPinned = a.pinnedAt !== null;
    const bPinned = b.pinnedAt !== null;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (
      a.pinnedAt !== null &&
      b.pinnedAt !== null &&
      a.pinnedAt !== b.pinnedAt
    ) {
      return b.pinnedAt - a.pinnedAt;
    }
    return b.updatedAt - a.updatedAt;
  });
}

// Returns all pinned threads plus up to `unpinnedLimit` unpinned threads (or all when filtering).
export function sliceVisibleWorkspaceThreads(
  threads: readonly Thread[],
  unpinnedLimit: number,
  showAll: boolean,
): { visible: Thread[]; remainingCount: number } {
  if (showAll) {
    return { visible: [...threads], remainingCount: 0 };
  }
  const [pinned, unpinned] = partition(
    threads,
    (thread) => thread.pinnedAt !== null,
  );
  const boundedLimit = Math.max(0, unpinnedLimit);
  const visibleUnpinned = unpinned.slice(0, boundedLimit);
  return {
    visible: [...pinned, ...visibleUnpinned],
    remainingCount: Math.max(0, unpinned.length - visibleUnpinned.length),
  };
}

// Selects the next active thread in the same workspace after removing `removedThread`, or null to return to Home.
export function selectNextActiveThreadAfterRemoval(
  threads: readonly Thread[],
  removedThread: Thread,
): { nextThreadId: string | null; workspaceId: string | null } {
  const removedPathKey = normalizeExecutionRootPathKey(removedThread.workspace);
  const sameWorkspace = sortWorkspaceThreads(
    threads.filter((thread) => {
      if (thread.archivedAt !== null) return false;
      if (removedThread.workspaceId && thread.workspaceId) {
        return thread.workspaceId === removedThread.workspaceId;
      }
      return normalizeExecutionRootPathKey(thread.workspace) === removedPathKey;
    }),
  );
  const removedIndex = sameWorkspace.findIndex(
    (thread) => thread.id === removedThread.id,
  );
  const remaining = sameWorkspace.filter(
    (thread) => thread.id !== removedThread.id,
  );
  if (remaining.length === 0) {
    return { nextThreadId: null, workspaceId: removedThread.workspaceId };
  }
  const targetIndex =
    removedIndex >= 0 ? Math.min(removedIndex, remaining.length - 1) : 0;
  const next = remaining[targetIndex] ?? null;
  return {
    nextThreadId: next?.id ?? null,
    workspaceId: next?.workspaceId ?? removedThread.workspaceId,
  };
}

// Trims and validates a user-entered manual thread title against the 120-character limit.
export function validateThreadTitleInput(
  raw: string,
): { ok: true; title: string } | { ok: false; reason: "empty" | "too-long" } {
  const normalized = raw.replace(/[\r\n]+/g, " ").trim();
  if (normalized.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (Array.from(normalized).length > MAX_THREAD_TITLE_CHARS) {
    return { ok: false, reason: "too-long" };
  }
  return { ok: true, title: normalized };
}

// Groups active (non-archived) threads under their owning workspace, preserving pinned-first order and search filtering.
export function groupThreadsByWorkspace(
  workspaces: readonly Workspace[],
  threads: readonly Thread[],
  rawFilter: string,
): GroupedWorkspaceView {
  const query = rawFilter.trim().toLowerCase();
  const threadsByWorkspaceId = new Map<string, Thread[]>();
  const workspaceIdByPath = new Map<string, string>();
  for (const workspace of workspaces) {
    threadsByWorkspaceId.set(workspace.id, []);
    workspaceIdByPath.set(
      normalizeExecutionRootPathKey(workspace.path),
      workspace.id,
    );
  }

  const unmatchedThreads: Thread[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const ownerId =
      (thread.workspaceId && threadsByWorkspaceId.has(thread.workspaceId)
        ? thread.workspaceId
        : null) ??
      workspaceIdByPath.get(normalizeExecutionRootPathKey(thread.workspace));
    if (ownerId) {
      threadsByWorkspaceId.get(ownerId)?.push(thread);
    } else if (!query || threadMatchesQuery(thread, query)) {
      unmatchedThreads.push(thread);
    }
  }

  const groups: WorkspaceThreadGroup[] = [];
  for (const workspace of workspaces) {
    const owned = sortWorkspaceThreads(
      threadsByWorkspaceId.get(workspace.id) ?? [],
    );
    if (!query) {
      groups.push({ workspace, threads: owned });
      continue;
    }
    const workspaceMatches = workspaceMatchesQuery(workspace, query);
    const matchingThreads = workspaceMatches
      ? owned
      : owned.filter((thread) => threadMatchesQuery(thread, query));
    if (workspaceMatches || matchingThreads.length > 0) {
      groups.push({ workspace, threads: matchingThreads });
    }
  }

  return {
    groups,
    unmatchedThreads: sortWorkspaceThreads(unmatchedThreads),
  };
}

// Checks whether a workspace's name, path, or Git branch matches the search query.
function workspaceMatchesQuery(workspace: Workspace, query: string): boolean {
  return fuzzyMatchText(
    `${workspace.name} ${workspace.path} ${workspace.gitBranch ?? ""}`,
    query,
  );
}

// Checks whether a thread's title, provider, or workspace path matches the search query.
function threadMatchesQuery(thread: Thread, query: string): boolean {
  return fuzzyMatchText(
    `${thread.title ?? ""} ${thread.provider.provider} ${providerDisplayLabel(thread.provider.provider)} ${thread.workspace}`,
    query,
  );
}

// Shortens long filesystem paths from the middle so drive/root and leaf folder remain visible.
export function truncatePathMiddle(path: string, maxLength = 42): string {
  if (path.length <= maxLength || maxLength < 10) {
    return path;
  }
  const head = Math.ceil((maxLength - 1) * 0.4);
  const tail = maxLength - 1 - head;
  return `${path.slice(0, head)}…${path.slice(path.length - tail)}`;
}

/** Drop insertion edge relative to a target workspace group during drag-and-drop reordering. */
export type WorkspaceDropPosition = "before" | "after";

// Computes the next workspace ID order after dropping `draggedId` before or after `targetId`, or null if unchanged.
export function reorderWorkspacesByDrop(
  workspaceIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: WorkspaceDropPosition,
): string[] | null {
  const fromIndex = workspaceIds.indexOf(draggedId);
  const targetIndex = workspaceIds.indexOf(targetId);
  if (fromIndex < 0 || targetIndex < 0 || draggedId === targetId) {
    return null;
  }
  const remaining = workspaceIds.filter((id) => id !== draggedId);
  const remainingTargetIndex = remaining.indexOf(targetId);
  const insertIndex =
    position === "before" ? remainingTargetIndex : remainingTargetIndex + 1;
  const next = [
    ...remaining.slice(0, insertIndex),
    draggedId,
    ...remaining.slice(insertIndex),
  ];
  return next.every((id, index) => id === workspaceIds[index]) ? null : next;
}

// Computes the next workspace ID order after shifting `workspaceId` by `offset` positions, or null if unchanged.
export function moveWorkspaceByOffset(
  workspaceIds: readonly string[],
  workspaceId: string,
  offset: -1 | 1,
): string[] | null {
  const fromIndex = workspaceIds.indexOf(workspaceId);
  if (fromIndex < 0) return null;
  const toIndex = fromIndex + offset;
  if (toIndex < 0 || toIndex >= workspaceIds.length) return null;
  const next = [...workspaceIds];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return null;
  next.splice(toIndex, 0, moved);
  return next;
}
