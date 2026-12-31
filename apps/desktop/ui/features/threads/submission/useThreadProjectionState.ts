/**
 * Thread projection summary derivation, lifecycle recovery lookup, history navigation actions,
 * and missing-worktree rebuild execution state for `ThreadView`.
 */

import type { Thread, ThreadSnapshot, Turn, Workspace } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  type ThreadProjection,
  threadProjectionStore,
  useThreadStructuralProjection,
} from "@/agent/projection";
import type { ComposerCompactionState } from "@/features/threads/composer/context/contextUsageModel";
import {
  canRebuildMissingWorktree,
  isThreadWorktreeMissing,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import { useLifecycleStore } from "@/state";
import { findPendingThreadRecovery } from "./recoveryModel";

// Single-source derivation of active turn, compaction phase, and stopping flag from a snapshot.
export function deriveSnapshotCompactionStatus(
  snapshot: ThreadSnapshot | null | undefined,
) {
  const normalizedSnapshot = snapshot ?? null;
  const activeTurn = getActiveStandardTurn(normalizedSnapshot);
  const activeCompactionTurn = getActiveCompactionTurn(normalizedSnapshot);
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
  const isCompactionStopping =
    activeCompactionTurn?.status === "stopping" ||
    (hasInlineRunningCompaction && activeTurn?.status === "stopping");
  return {
    activeTurn,
    activeCompactionTurn,
    hasInlineRunningCompaction,
    compactionState,
    isCompactionStopping,
  };
}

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
  const anyActiveTurn = getActiveTurn(snapshot);
  const {
    activeTurn,
    activeCompactionTurn,
    compactionState,
    isCompactionStopping,
  } = deriveSnapshotCompactionStatus(snapshot);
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
    activeCompactionTurn,
    anyActiveTurn,
    compactionState,
    isCompactionStopping,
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

export interface CompactionCancelLatchEntry {
  inFlight: boolean;
  compactionKey: string | null;
  startingPhase: boolean;
}

export const MODULE_COMPACTION_CANCEL_LATCHES = new LRUCache<
  string,
  CompactionCancelLatchEntry
>({ max: MAX_CACHED_THREADS });

const compactionLatchListeners = new Set<() => void>();
let compactionLatchVersion = 0;
let latchProjectionUnsubscribe: (() => void) | null = null;

// Returns whether a cancel latch matches the current active compaction cycle.
export function matchesCompactionLatch(
  entry: CompactionCancelLatchEntry | undefined,
  compactionState: ComposerCompactionState,
  compactionKey: string | null,
): boolean {
  if (!entry || compactionState === "idle" || compactionKey === null) {
    return false;
  }
  return entry.startingPhase || entry.compactionKey === compactionKey;
}

// Resolves a stable key identifying the active compaction turn/item so back-to-back compactions clear stale latches.
export function resolveCompactionKey(
  activeTurn: Turn | null,
  activeCompactionTurn: Turn | null,
  compactionState: ComposerCompactionState,
): string | null {
  if (compactionState === "idle") return null;
  if (activeCompactionTurn) return activeCompactionTurn.id;
  if (activeTurn) {
    for (let i = activeTurn.items.length - 1; i >= 0; i -= 1) {
      const item = activeTurn.items[i];
      if (
        item?.kind === "compaction" &&
        (item.status === "running" || item.status === "queued")
      ) {
        return item.id;
      }
    }
  }
  return "starting";
}

// Reconciles a cached compaction cancel latch immutably, returning true when state changed.
export function reconcileCompactionLatchEntry(
  cache: LRUCache<string, CompactionCancelLatchEntry>,
  threadId: string,
  compactionState: ComposerCompactionState,
  compactionKey: string | null,
): boolean {
  const entry = cache.get(threadId);
  if (!entry || entry.inFlight) return false;
  if (compactionState === "idle") {
    cache.delete(threadId);
    return true;
  }
  if (
    entry.startingPhase &&
    compactionKey !== null &&
    compactionKey !== "starting"
  ) {
    cache.set(threadId, { ...entry, startingPhase: false, compactionKey });
    return true;
  }
  if (!entry.startingPhase && entry.compactionKey !== compactionKey) {
    cache.delete(threadId);
    return true;
  }
  return false;
}

export function maybeReleaseLatchProjectionSubscription(): void {
  if (
    MODULE_COMPACTION_CANCEL_LATCHES.size === 0 &&
    latchProjectionUnsubscribe
  ) {
    latchProjectionUnsubscribe();
    latchProjectionUnsubscribe = null;
  }
}

export function ensureLatchProjectionSubscription(): void {
  if (
    latchProjectionUnsubscribe ||
    MODULE_COMPACTION_CANCEL_LATCHES.size === 0
  ) {
    return;
  }
  latchProjectionUnsubscribe = threadProjectionStore.subscribe((state) => {
    let changed = false;
    for (const [tid, entry] of MODULE_COMPACTION_CANCEL_LATCHES.entries()) {
      if (entry.inFlight) continue;
      if (!(tid in state.projections)) {
        MODULE_COMPACTION_CANCEL_LATCHES.delete(tid);
        changed = true;
        continue;
      }
      const snapshot = state.projections[tid]?.snapshot;
      if (!snapshot) continue;
      const derived = deriveSnapshotCompactionStatus(snapshot);
      const nextKey = resolveCompactionKey(
        derived.activeTurn,
        derived.activeCompactionTurn,
        derived.compactionState,
      );
      if (
        reconcileCompactionLatchEntry(
          MODULE_COMPACTION_CANCEL_LATCHES,
          tid,
          derived.compactionState,
          nextKey,
        )
      ) {
        changed = true;
      }
    }
    if (changed) notifyCompactionLatches();
    maybeReleaseLatchProjectionSubscription();
  });
}

export function notifyCompactionLatches(): void {
  compactionLatchVersion += 1;
  for (const listener of compactionLatchListeners) {
    listener();
  }
}

export function subscribeCompactionLatches(listener: () => void): () => void {
  compactionLatchListeners.add(listener);
  return () => {
    compactionLatchListeners.delete(listener);
  };
}

export function getCompactionLatchVersion(): number {
  return compactionLatchVersion;
}

// Removes any pending compaction cancel latch when a thread is deleted.
export function clearThreadCompactionLatch(threadId: string): void {
  if (MODULE_COMPACTION_CANCEL_LATCHES.delete(threadId)) {
    maybeReleaseLatchProjectionSubscription();
    notifyCompactionLatches();
  }
}

// Synchronizes per-thread compaction cancel latch state when switching threads or advancing compactions.
export function useCompactionLatchSync(
  threadId: string,
  compactionState: ComposerCompactionState,
  compactionKey: string | null,
  cancelLatchesRef: { current: LRUCache<string, CompactionCancelLatchEntry> },
): void {
  useEffect(() => {
    if (
      reconcileCompactionLatchEntry(
        cancelLatchesRef.current,
        threadId,
        compactionState,
        compactionKey,
      )
    ) {
      maybeReleaseLatchProjectionSubscription();
      notifyCompactionLatches();
    }
  }, [cancelLatchesRef, compactionKey, compactionState, threadId]);
}
