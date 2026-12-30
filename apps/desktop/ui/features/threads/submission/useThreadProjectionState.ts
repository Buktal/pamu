/**
 * Thread projection summary derivation, lifecycle recovery lookup, history navigation actions,
 * and missing-worktree rebuild execution state for `ThreadView`.
 */

import type { Thread, ThreadSnapshot, Turn, Workspace } from "@pamu/contracts";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  isTurnStatusActive,
  type ThreadProjection,
  threadProjectionStore,
} from "@/agent/projection";
import type { ComposerCompactionState } from "@/features/threads/composer/context/contextUsageModel";
import {
  canRebuildMissingWorktree,
  isThreadWorktreeMissing,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { useLifecycleStore } from "@/state";
import { findPendingThreadRecovery } from "./recoveryModel";

// Derives read-only turn, compaction, history, and workspace projection fields for `ThreadView`.
function deriveThreadProjectionSummary(
  thread: Thread,
  workspace: Workspace | null,
  projection: ThreadProjection | null | undefined,
) {
  const snapshot = projection?.snapshot ?? null;
  const projectedThread = snapshot?.thread ?? thread;
  const turns = snapshot?.turns ?? [];
  const totalTurnCount = snapshot?.totalTurnCount ?? turns.length;
  const hasMoreHistory = snapshot?.hasMoreHistory ?? false;
  const activeTurn = getActiveStandardTurn(snapshot);
  const activeCompactionTurn = getActiveCompactionTurn(snapshot);
  const anyActiveTurn = getActiveTurn(snapshot);
  const hasInlineRunningCompaction =
    activeTurn?.items.some(
      (item) =>
        item.kind === "compaction" &&
        (item.status === "running" || item.status === "queued"),
    ) ?? false;
  const hasQueuedCompactionItem =
    activeCompactionTurn?.items.some(
      (item) => item.kind === "compaction" && item.status === "queued",
    ) ?? false;
  const compactionState: ComposerCompactionState = hasQueuedCompactionItem
    ? "queued"
    : activeCompactionTurn !== null ||
        hasInlineRunningCompaction ||
        snapshot?.compactionStarting
      ? "running"
      : "idle";
  const workspaceMissing = workspace !== null && !workspace.available;
  const worktreeMissing =
    !workspaceMissing && isThreadWorktreeMissing(projectedThread);

  return {
    snapshot,
    projectedThread,
    isArchived: projectedThread.archivedAt !== null,
    isInstanceDeleted: projectedThread.instanceDeleted,
    turns,
    totalTurnCount,
    hasMoreHistory,
    hasNewerHistory: projection?.hasNewerHistory ?? false,
    loadingOlder: projection?.loadingOlder ?? false,
    loadingNewer: projection?.loadingNewer ?? false,
    historyError: projection?.historyError ?? null,
    anchoredTurnId: projection?.anchoredTurnId ?? null,
    anchorNonce: projection?.anchorNonce ?? 0,
    pendingRequests: snapshot?.requests ?? [],
    executionPlan: snapshot?.plan ?? null,
    activeTurn,
    anyActiveTurn,
    compactionState,
    hasCompletedTurns:
      turns.some(
        (item) => item.kind !== "compaction" && item.status === "completed",
      ) ||
      (hasMoreHistory && totalTurnCount > 0),
    latestTurnId: turns[turns.length - 1]?.id ?? null,
    providerLabel:
      projectedThread.instanceDisplayName?.trim() ||
      providerDisplayLabel(projectedThread.provider.provider),
    workspaceMissing,
    worktreeMissing,
    canRebuildWorktree:
      worktreeMissing && canRebuildMissingWorktree(projectedThread),
    threadWorktreePath: normalizeWorktreePath(projectedThread.worktreePath),
    threadWorkspaceId: workspace?.id ?? projectedThread.workspaceId ?? null,
    resolvedExecutionPath: resolveThreadExecutionPath(
      projectedThread,
      workspace,
    ),
    streamConnecting:
      !projection || (projection.status === "connecting" && snapshot === null),
  };
}

export type ThreadProjectionSummary = ReturnType<
  typeof deriveThreadProjectionSummary
>;

// Manages missing-worktree rebuild execution state and clears errors once the worktree returns.
function useWorktreeRebuildAction(params: {
  threadId: string;
  worktreeMissing: boolean;
  canRebuildWorktree: boolean;
  onRebuildWorktree?: (
    threadId: string,
  ) => Promise<{ ok: true } | { ok: false; errorMessage: string }>;
}) {
  const { threadId, worktreeMissing, canRebuildWorktree, onRebuildWorktree } =
    params;
  const [isRebuildingWorktree, setIsRebuildingWorktree] = useState(false);
  const [rebuildWorktreeError, setRebuildWorktreeError] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!worktreeMissing) {
      setRebuildWorktreeError(null);
    }
  }, [worktreeMissing]);

  const handleRebuildWorktree = useCallback(async () => {
    if (isRebuildingWorktree || !canRebuildWorktree || !onRebuildWorktree) {
      return;
    }
    setIsRebuildingWorktree(true);
    setRebuildWorktreeError(null);
    try {
      const outcome = await onRebuildWorktree(threadId);
      if (!outcome.ok) {
        setRebuildWorktreeError(outcome.errorMessage);
      }
    } finally {
      setIsRebuildingWorktree(false);
    }
  }, [canRebuildWorktree, isRebuildingWorktree, onRebuildWorktree, threadId]);

  return {
    isRebuildingWorktree,
    rebuildWorktreeError,
    handleRebuildWorktree,
  };
}

// Returns whether an active turn contains a running or queued inline compaction item.
function hasInlineActiveCompactionItem(turn: Turn): boolean {
  return turn.items.some(
    (item) =>
      item.kind === "compaction" &&
      (item.status === "running" || item.status === "queued"),
  );
}

// Returns whether an active turn contains a queued compaction item.
function hasQueuedCompactionItem(turn: Turn): boolean {
  return turn.items.some(
    (item) => item.kind === "compaction" && item.status === "queued",
  );
}

// Compares subagent items across two active turns by reference in order without allocating intermediate arrays.
function areActiveTurnSubagentsEqual(prev: Turn, next: Turn): boolean {
  let prevIdx = 0;
  let nextIdx = 0;
  const prevItems = prev.items;
  const nextItems = next.items;
  while (true) {
    while (
      prevIdx < prevItems.length &&
      prevItems[prevIdx]?.kind !== "subagent_summary"
    ) {
      prevIdx += 1;
    }
    while (
      nextIdx < nextItems.length &&
      nextItems[nextIdx]?.kind !== "subagent_summary"
    ) {
      nextIdx += 1;
    }
    const prevDone = prevIdx >= prevItems.length;
    const nextDone = nextIdx >= nextItems.length;
    if (prevDone && nextDone) return true;
    if (prevDone !== nextDone) return false;
    if (prevItems[prevIdx] !== nextItems[nextIdx]) return false;
    prevIdx += 1;
    nextIdx += 1;
  }
}

// Checks whether two active tail turns are structurally identical while ignoring textDelta and turnItemDelta content updates.
function areActiveTurnsStructurallyEqual(prev: Turn, next: Turn): boolean {
  if (prev === next) return true;
  return (
    prev.id === next.id &&
    prev.status === next.status &&
    prev.kind === next.kind &&
    prev.prompt === next.prompt &&
    prev.error === next.error &&
    prev.failure === next.failure &&
    prev.checkpoint === next.checkpoint &&
    prev.completedAt === next.completedAt &&
    hasInlineActiveCompactionItem(prev) ===
      hasInlineActiveCompactionItem(next) &&
    hasQueuedCompactionItem(prev) === hasQueuedCompactionItem(next) &&
    areActiveTurnSubagentsEqual(prev, next)
  );
}

// Checks whether two turn lists share identical frozen turn references and structurally equal trailing active turns.
function areTurnListsStructurallyEqual(
  prevTurns: readonly Turn[],
  nextTurns: readonly Turn[],
): boolean {
  if (prevTurns === nextTurns) return true;
  if (prevTurns.length !== nextTurns.length) return false;

  let splitIndex = prevTurns.length;
  while (
    splitIndex > 0 &&
    isTurnStatusActive(prevTurns[splitIndex - 1]?.status ?? "completed")
  ) {
    splitIndex -= 1;
  }

  for (let index = 0; index < splitIndex; index += 1) {
    if (prevTurns[index] !== nextTurns[index]) return false;
  }

  for (let index = splitIndex; index < prevTurns.length; index += 1) {
    const prevTurn = prevTurns[index];
    const nextTurn = nextTurns[index];
    if (!prevTurn || !nextTurn) return false;
    if (!isTurnStatusActive(nextTurn.status)) return false;
    if (!areActiveTurnsStructurallyEqual(prevTurn, nextTurn)) return false;
  }
  return true;
}

// Checks whether two thread snapshots are structurally equivalent for ThreadView shell rendering.
function areSnapshotsStructurallyEqual(
  prev: ThreadSnapshot | null,
  next: ThreadSnapshot | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.thread === next.thread &&
    prev.totalTurnCount === next.totalTurnCount &&
    prev.hasMoreHistory === next.hasMoreHistory &&
    prev.requests === next.requests &&
    prev.plan === next.plan &&
    prev.notices === next.notices &&
    prev.capabilities === next.capabilities &&
    prev.compactionStarting === next.compactionStarting &&
    prev.queuedFollowups === next.queuedFollowups &&
    prev.followupPauseReason === next.followupPauseReason &&
    prev.pendingImmediateFollowupId === next.pendingImmediateFollowupId &&
    areTurnListsStructurallyEqual(prev.turns, next.turns)
  );
}

// Compares two ThreadProjection records structurally, ignoring active-turn textDelta and turnItemDelta mutations.
export function areThreadProjectionsStructurallyEqual(
  prev: ThreadProjection | null,
  next: ThreadProjection | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.threadId === next.threadId &&
    prev.status === next.status &&
    prev.error === next.error &&
    prev.hasNewerHistory === next.hasNewerHistory &&
    prev.loadingOlder === next.loadingOlder &&
    prev.loadingNewer === next.loadingNewer &&
    prev.historyError === next.historyError &&
    prev.anchoredTurnId === next.anchoredTurnId &&
    prev.anchorNonce === next.anchorNonce &&
    areSnapshotsStructurallyEqual(prev.snapshot, next.snapshot)
  );
}

// Subscribes to threadProjectionStore and notifies only when structural thread fields or frozen turns change.
export function useThreadStructuralProjection(
  threadId: string | null,
): ThreadProjection | null {
  const cacheRef = useRef<{
    threadId: string | null;
    lastRaw: ThreadProjection | null;
    stable: ThreadProjection | null;
  }>({ threadId: null, lastRaw: null, stable: null });

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      threadProjectionStore.subscribe(onStoreChange),
    [],
  );

  const getSnapshot = useCallback((): ThreadProjection | null => {
    const current = threadId
      ? (threadProjectionStore.getState().projections[threadId] ?? null)
      : null;
    const cache = cacheRef.current;
    if (cache.threadId === threadId && Object.is(cache.lastRaw, current)) {
      return cache.stable;
    }
    cache.threadId = threadId;
    cache.lastRaw = current;
    if (!areThreadProjectionsStructurallyEqual(cache.stable, current)) {
      cache.stable = current;
    }
    return cache.stable;
  }, [threadId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// Bundles lifecycle store selectors, structural thread projection summary, recovery state, history actions, and worktree rebuild controls.
export function useThreadProjectionState(
  thread: Thread,
  workspace: Workspace | null,
  onRebuildWorktree?: (
    threadId: string,
  ) => Promise<{ ok: true } | { ok: false; errorMessage: string }>,
) {
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const reconciledTurns = useLifecycleStore((state) => state.reconciledTurns);
  const dismissedRecoveryTurnIds = useLifecycleStore(
    (state) => state.dismissedRecoveryTurnIds,
  );
  const dismissRecoveryTurn = useLifecycleStore(
    (state) => state.dismissRecoveryTurn,
  );
  const projection = useThreadStructuralProjection(thread.id);
  const summary = useMemo(
    () => deriveThreadProjectionSummary(thread, workspace, projection),
    [projection, thread, workspace],
  );
  const worktreeRebuild = useWorktreeRebuildAction({
    threadId: summary.projectedThread.id,
    worktreeMissing: summary.worktreeMissing,
    canRebuildWorktree: summary.canRebuildWorktree,
    onRebuildWorktree,
  });
  const pendingRecovery = useMemo(
    () =>
      findPendingThreadRecovery({
        snapshot: summary.snapshot,
        reconciledTurns,
        dismissedTurnIds: dismissedRecoveryTurnIds,
      }),
    [dismissedRecoveryTurnIds, reconciledTurns, summary.snapshot],
  );
  const projectionActions = useMemo(
    () => ({
      clearAnchoredTurn: () =>
        threadProjectionStore.getState().clearAnchoredTurn(thread.id),
      loadOlderHistory: () =>
        void threadProjectionStore.getState().loadOlderHistory(thread.id),
      loadNewerHistory: () =>
        void threadProjectionStore.getState().loadNewerHistory(thread.id),
      jumpToLatestHistory: () =>
        void threadProjectionStore.getState().jumpToLatestHistory(thread.id),
      retryActiveSubscription: () =>
        void threadProjectionStore.getState().retryActiveSubscription(),
    }),
    [thread.id],
  );
  return {
    exitSettling,
    dismissRecoveryTurn,
    projection,
    summary,
    pendingRecovery,
    projectionActions,
    ...worktreeRebuild,
  };
}
