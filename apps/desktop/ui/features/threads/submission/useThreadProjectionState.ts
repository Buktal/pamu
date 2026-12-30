/**
 * Thread projection summary derivation, lifecycle recovery lookup, history navigation actions,
 * and missing-worktree rebuild execution state for `ThreadView`.
 */

import type { Thread, Workspace } from "@pamu/contracts";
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
  const isCompactionStopping =
    activeCompactionTurn?.status === "stopping" ||
    (hasInlineRunningCompaction && activeTurn?.status === "stopping");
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
