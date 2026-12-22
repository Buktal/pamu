/**
 * React hooks and pure projection summary derivation for `ThreadView`:
 * owns thread projection summary, per-thread draft hydration/flush, isolated follow-up edit
 * attachment scoping, and missing-worktree rebuild state.
 */

import type { ProviderCapabilities, Thread, Workspace } from "@pamu/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  type ThreadProjection,
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projection";
import { CONTEXT_COMPACTION_REMINDER_THRESHOLD } from "@/features/threads/composer/ContextUsageButton";
import type { ComposerCompactionState } from "@/features/threads/composer/context/contextUsageModel";
import { toTurnAttachmentMetas } from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { useComposerAttachments } from "@/features/threads/composer-attachments/useComposerAttachments";
import type {
  ComposerEditorChange,
  ComposerEditorHandle,
} from "@/features/threads/composer-editor/ComposerEditor";
import {
  canRebuildMissingWorktree,
  isThreadWorktreeMissing,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
import { providerDisplayLabel } from "@/lib/providerLabel";
import { useDraftStore, useLifecycleStore } from "@/state";
import {
  followupEditAttachmentScope,
  useFollowupQueueStore,
} from "./followupQueueStore";
import { findPendingThreadRecovery } from "./recoveryModel";
import { isThreadComposerAttachmentsDisabled } from "./threadActivityModel";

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
  const compactionState: ComposerCompactionState =
    activeCompactionTurn?.status === "queued"
      ? "queued"
      : activeCompactionTurn !== null || hasInlineRunningCompaction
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

// Bundles lifecycle store selectors, thread projection summary, recovery state, history actions, and worktree rebuild controls.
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
  const projection = useThreadProjection(thread.id);
  const summary = deriveThreadProjectionSummary(thread, workspace, projection);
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

// Hydrates/flushes one thread's persisted draft store slice and exposes bound draft selectors.
function useThreadDraftBinding(threadId: string) {
  const draft = useDraftStore((state) => state.threadDrafts[threadId] ?? "");
  const richDraft = useDraftStore(
    (state) => state.threadRichDrafts[threadId] ?? null,
  );
  const draftTruncated = useDraftStore((state) =>
    Boolean(state.threadDraftTruncated[threadId]),
  );
  const draftError = useDraftStore(
    (state) => state.threadDraftErrors[threadId] ?? null,
  );
  const sendError = useDraftStore(
    (state) => state.threadSendErrors[threadId] ?? null,
  );
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const clearThreadDraftError = useDraftStore(
    (state) => state.clearThreadDraftError,
  );
  const dismissThreadDraftTruncated = useDraftStore(
    (state) => state.dismissThreadDraftTruncated,
  );
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);

  useEffect(() => {
    void useDraftStore.getState().hydrateThreadDraft(threadId);
    return () => {
      void useDraftStore.getState().flushThreadDraft(threadId);
    };
  }, [threadId]);

  return {
    draft,
    richDraft,
    draftTruncated,
    draftError,
    sendError,
    setThreadDraft,
    clearThreadDraftError,
    dismissThreadDraftTruncated,
    setThreadSendError,
  };
}

// Coordinates persisted thread drafts, active composer attachment scoping, and edit-slot routing.
export function useThreadComposerSession(params: {
  threadId: string;
  providerId: string;
  capabilities: ProviderCapabilities;
  workspacePath: string | null;
  workspaceId: string | null;
  worktreePath: string | null;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  isArchived: boolean;
  effectiveDeletedBlock: boolean;
  worktreeMissing: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
}) {
  const { threadId } = params;
  const draftSlice = useThreadDraftBinding(threadId);
  const editingQueuedSession = useFollowupQueueStore(
    (state) => state.editingByThread[threadId] ?? null,
  );
  const realUnsentAttachmentCount = useComposerAttachmentStore(
    (state) => state.scopes[threadId]?.length ?? 0,
  );
  const activeAttachmentScope = editingQueuedSession
    ? followupEditAttachmentScope(threadId)
    : threadId;

  const attachments = useComposerAttachments({
    scopeKey: activeAttachmentScope,
    providerId: params.providerId,
    capabilities: params.capabilities,
    workspacePath: params.workspacePath,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    editorRef: params.composerEditorRef,
    disabled: isThreadComposerAttachmentsDisabled({
      isArchived: params.isArchived,
      isInstanceDeleted: params.effectiveDeletedBlock,
      worktreeMissing: params.worktreeMissing,
      exitSettling: params.exitSettling,
    }),
    // Keep in-workspace `@` reference drops enabled while streaming (consistent with typing and File Explorer insertion).
    allowWorkspaceDrops:
      !params.isArchived &&
      !params.effectiveDeletedBlock &&
      !params.worktreeMissing &&
      !params.exitSettling &&
      !params.hasPendingRequests,
  });

  const readReadyAttachments = useCallback(() => {
    const items = useComposerAttachmentStore.getState().scopes[threadId] ?? [];
    return toTurnAttachmentMetas(items);
  }, [threadId]);

  const hasTextOrRefs =
    draftSlice.draft.trim().length > 0 ||
    (draftSlice.richDraft?.references.length ?? 0) > 0;

  return {
    draft: draftSlice.draft,
    richDraft: draftSlice.richDraft,
    draftTruncated: draftSlice.draftTruncated,
    draftError: draftSlice.draftError,
    sendError: draftSlice.sendError,
    editingQueuedSession,
    attachments,
    readReadyAttachments,
    hasSubmitContent: hasTextOrRefs || attachments.readyMetas.length > 0,
    hasUnsentDraft: hasTextOrRefs || realUnsentAttachmentCount > 0,
    applyDraftChange: (
      change: ComposerEditorChange,
      onDraftChanged: (text: string) => void,
    ) => {
      const nextRichDraft = {
        editorStateJson: change.editorStateJson,
        references: change.references,
      };
      if (useFollowupQueueStore.getState().editingByThread[threadId]) {
        useFollowupQueueStore
          .getState()
          .updateEditingDraft(threadId, change.text, nextRichDraft);
      } else {
        draftSlice.setThreadDraft(threadId, change.text, nextRichDraft);
        onDraftChanged(change.text);
      }
      if (draftSlice.sendError && !change.hasInvalidReferences) {
        draftSlice.setThreadSendError(threadId, null);
      }
    },
    flushDraft: () => {
      if (useFollowupQueueStore.getState().editingByThread[threadId]) return;
      void useDraftStore.getState().flushThreadDraft(threadId);
    },
    dismissDraftTruncated: () =>
      draftSlice.dismissThreadDraftTruncated(threadId),
    dismissDraftError: () => draftSlice.clearThreadDraftError(threadId),
    dismissSendError: () => draftSlice.setThreadSendError(threadId, null),
  };
}

// Manages controlled/uncontrolled failure-banner and compaction-reminder dismissals for `ThreadComposerArea`.
export function useComposerBannerDismissals(params: {
  thread: Thread;
  controlledDismissedFailureTurnIds?: readonly string[];
  onDismissFailureTurnId?: (turnId: string) => void;
  controlledDismissedReminderThreadId?: string | null;
  onDismissedReminderThreadIdChange?: (threadId: string | null) => void;
}) {
  const {
    thread,
    controlledDismissedFailureTurnIds,
    onDismissFailureTurnId,
    controlledDismissedReminderThreadId,
    onDismissedReminderThreadIdChange,
  } = params;
  const [internalDismissedFailureTurnIds, setInternalDismissedFailureTurnIds] =
    useState<string[]>([]);
  const [
    internalDismissedReminderThreadId,
    setInternalDismissedReminderThreadId,
  ] = useState<string | null>(null);

  const dismissedFailureTurnIds =
    controlledDismissedFailureTurnIds ?? internalDismissedFailureTurnIds;
  const dismissedReminderThreadId =
    controlledDismissedReminderThreadId !== undefined
      ? controlledDismissedReminderThreadId
      : internalDismissedReminderThreadId;
  const setDismissedReminderThreadId =
    onDismissedReminderThreadIdChange ?? setInternalDismissedReminderThreadId;

  const dismissFailureTurnId = (turnId: string) => {
    if (onDismissFailureTurnId) {
      onDismissFailureTurnId(turnId);
    } else {
      setInternalDismissedFailureTurnIds((prev) =>
        prev.includes(turnId) ? prev : [...prev, turnId],
      );
    }
  };

  const contextUsageRatio =
    thread.contextUsage &&
    thread.contextUsage.maxTokens !== null &&
    thread.contextUsage.maxTokens > 0
      ? thread.contextUsage.usedTokens / thread.contextUsage.maxTokens
      : null;

  // Re-arms the ~85% reminder automatically after compaction refreshes context below the threshold.
  useEffect(() => {
    if (
      dismissedReminderThreadId === thread.id &&
      (thread.contextUsagePending ||
        contextUsageRatio === null ||
        contextUsageRatio < CONTEXT_COMPACTION_REMINDER_THRESHOLD)
    ) {
      setDismissedReminderThreadId(null);
    }
  }, [
    contextUsageRatio,
    dismissedReminderThreadId,
    setDismissedReminderThreadId,
    thread.contextUsagePending,
    thread.id,
  ]);

  return {
    dismissedFailureTurnIds,
    dismissFailureTurnId,
    dismissedReminderThreadId,
    setDismissedReminderThreadId,
  };
}
