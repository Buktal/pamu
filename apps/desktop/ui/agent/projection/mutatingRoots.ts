/**
 * Derived active mutating execution-root index maintained incrementally by `threadProjectionStore`.
 * Updates only when a thread enters or leaves an active mutating turn (or changes execution root),
 * keeping reference identity stable across 60fps streaming delta frames so write-lease subscribers
 * perform zero work during token streaming.
 */

import type { ThreadSnapshot } from "@pamu/contracts";
import {
  type ExecutionRootTarget,
  normalizeExecutionRootPathKey,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
import type { ThreadProjection } from "./historyMerge";
import { hasActiveTurn } from "./reducer";

/** Pre-normalized execution-root occupancy record for one thread holding an active mutating turn. */
export interface ActiveMutatingExecutionRoot {
  workspaceId: string | null;
  worktreePath: string | null;
  executionRootKey: string;
}

// Derives the normalized mutating execution root for one thread snapshot, or null when idle or read-only.
export function deriveActiveMutatingExecutionRoot(
  snapshot: ThreadSnapshot | null,
): ActiveMutatingExecutionRoot | null {
  if (!snapshot || snapshot.thread.permissionMode === "read_only") {
    return null;
  }
  if (!hasActiveTurn(snapshot)) {
    return null;
  }
  return {
    workspaceId: snapshot.thread.workspaceId,
    worktreePath: normalizeWorktreePath(snapshot.thread.worktreePath),
    executionRootKey: normalizeExecutionRootPathKey(
      resolveThreadExecutionPath(snapshot.thread),
    ),
  };
}

// Checks whether two normalized active mutating execution-root entries represent the same physical target.
function sameActiveMutatingRoot(
  a: ActiveMutatingExecutionRoot | undefined,
  b: ActiveMutatingExecutionRoot | null,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.workspaceId === b.workspaceId &&
    a.worktreePath === b.worktreePath &&
    a.executionRootKey === b.executionRootKey
  );
}

// Checks whether any currently active mutating thread was evicted from `nextProjections`.
function hasEvictedActiveThread(
  prevRoots: Readonly<Record<string, ActiveMutatingExecutionRoot>>,
  nextProjections: Readonly<Record<string, ThreadProjection>>,
): boolean {
  for (const threadId of Object.keys(prevRoots)) {
    if (!(threadId in nextProjections)) {
      return true;
    }
  }
  return false;
}

// Incrementally reconciles `activeMutatingExecutionRoots` after a single thread projection write.
export function reconcileActiveMutatingExecutionRoots(
  prevRoots: Readonly<Record<string, ActiveMutatingExecutionRoot>>,
  prevProjections: Readonly<Record<string, ThreadProjection>>,
  nextProjections: Readonly<Record<string, ThreadProjection>>,
  updatedThreadId: string,
): Readonly<Record<string, ActiveMutatingExecutionRoot>> {
  const prevRoot = prevRoots[updatedThreadId];
  const prevSnapshot = prevProjections[updatedThreadId]?.snapshot ?? null;
  const nextSnapshot = nextProjections[updatedThreadId]?.snapshot ?? null;
  const evicted = hasEvictedActiveThread(prevRoots, nextProjections);

  // Fast path: during 60fps streaming deltas, `snapshot.thread` is reference-identical and active status is unchanged.
  if (!evicted && nextSnapshot !== null && prevSnapshot !== null) {
    const nextIsMutatingActive =
      nextSnapshot.thread.permissionMode !== "read_only" &&
      hasActiveTurn(nextSnapshot);
    if (!nextIsMutatingActive && !prevRoot) {
      return prevRoots;
    }
    if (
      nextIsMutatingActive &&
      prevRoot &&
      prevSnapshot.thread === nextSnapshot.thread
    ) {
      return prevRoots;
    }
  }

  const nextRoot = deriveActiveMutatingExecutionRoot(nextSnapshot);
  if (!evicted && sameActiveMutatingRoot(prevRoot, nextRoot)) {
    return prevRoots;
  }

  const nextRoots: Record<string, ActiveMutatingExecutionRoot> = {};
  for (const [threadId, entry] of Object.entries(prevRoots)) {
    if (threadId !== updatedThreadId && threadId in nextProjections) {
      nextRoots[threadId] = entry;
    }
  }
  if (nextRoot) {
    nextRoots[updatedThreadId] = nextRoot;
  }
  return nextRoots;
}

// Derives the full active mutating execution-root index from an arbitrary projection record.
export function deriveAllActiveMutatingExecutionRoots(
  projections: Readonly<Record<string, ThreadProjection>>,
): Readonly<Record<string, ActiveMutatingExecutionRoot>> {
  const roots: Record<string, ActiveMutatingExecutionRoot> = {};
  for (const [threadId, projection] of Object.entries(projections)) {
    const active = deriveActiveMutatingExecutionRoot(projection.snapshot);
    if (active) {
      roots[threadId] = active;
    }
  }
  return roots;
}

// Checks whether any active mutating execution root targets the exact physical directory of `executionRoot`.
export function matchesActiveMutatingExecutionRoot(
  activeRoots: Readonly<Record<string, ActiveMutatingExecutionRoot>>,
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "executionRootKey"
  > | null,
): boolean {
  if (!executionRoot) return false;
  const entries = Object.values(activeRoots);
  if (entries.length === 0) return false;

  const targetWorktree = normalizeWorktreePath(executionRoot.worktreePath);
  const targetExecKey = executionRoot.executionRootKey.trim()
    ? normalizeExecutionRootPathKey(executionRoot.executionRootKey)
    : targetWorktree
      ? normalizeExecutionRootPathKey(targetWorktree)
      : "";
  const normalizedTargetWorktree = targetWorktree
    ? normalizeExecutionRootPathKey(targetWorktree)
    : "";

  for (const active of entries) {
    if (targetWorktree === null && active.worktreePath === null) {
      if (
        active.workspaceId === executionRoot.workspaceId ||
        (targetExecKey.length > 0 && active.executionRootKey === targetExecKey)
      ) {
        return true;
      }
      continue;
    }
    if (targetWorktree !== null && active.worktreePath !== null) {
      if (
        (targetExecKey.length > 0 &&
          active.executionRootKey === targetExecKey) ||
        normalizeExecutionRootPathKey(active.worktreePath) ===
          normalizedTargetWorktree
      ) {
        return true;
      }
      continue;
    }
    if (targetExecKey.length > 0 && active.executionRootKey === targetExecKey) {
      return true;
    }
  }

  return false;
}
