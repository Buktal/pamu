/**
 * React hook orchestrating per-thread prompt history recall, bounded follow-up queue controls,
 * isolated edit-slot actions, projection-driven auto-flush, and edit-and-resend.
 */

import type { Turn, WorkspaceReferenceValidation } from "@pamu/contracts";
import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { useEditAndResendControls } from "./editAndResend";
import {
  beginQueuedFollowupEdit,
  type DirectFollowupSender,
  enqueueComposerFollowup,
  type FollowupDispatchContext,
  type FollowupEnqueueMessages,
  type FollowupInterruptHandler,
  finishQueuedFollowupEditInComposer,
  flushFollowupFromProjectionSnapshot,
  flushQueuedFollowupOnTransition,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowupInComposer,
  resumePausedFollowupQueue,
  sendComposerFollowupNow,
  sendQueuedFollowupNow,
} from "./followupQueueOperations";
import {
  EMPTY_FOLLOWUP_QUEUE,
  type FollowupQueuePauseReason,
  MAX_QUEUED_FOLLOWUPS,
  type QueuedFollowupEditSession,
  type QueuedFollowupItem,
  type ThreadFollowupQueueControls,
  useFollowupQueueStore,
} from "./followupQueueStore";
import { buildThreadPromptHistory } from "./turnHistory";

// Builds the memoized follow-up queue action controls bound to one thread's composer editor.
function buildThreadFollowupQueueControls(params: {
  threadId: string;
  queuedFollowups: readonly QueuedFollowupItem[];
  editingSession: QueuedFollowupEditSession | null;
  hasUnsentDraft: boolean;
  pauseReason: FollowupQueuePauseReason | null;
  pendingImmediateItemId: string | null;
  activeTurnRunning: boolean;
  canInterrupt: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  hasPendingProviderSwitch: boolean;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  onInterrupt?: FollowupInterruptHandler;
  onSendDirectPrompt: DirectFollowupSender;
  onInvalidQueuedItem: (
    item: QueuedFollowupItem,
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
  messages: FollowupEnqueueMessages;
}): ThreadFollowupQueueControls {
  const {
    threadId,
    queuedFollowups,
    editingSession,
    hasUnsentDraft,
    pauseReason,
    pendingImmediateItemId,
    activeTurnRunning,
    canInterrupt,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    composerEditorRef,
    onCompact,
    onInterrupt,
    onSendDirectPrompt,
    onInvalidQueuedItem,
    messages,
  } = params;
  const dispatchContext: FollowupDispatchContext = {
    threadId,
    activeTurnRunning,
    canInterrupt,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    getEditorHandle: () => composerEditorRef.current,
    attachmentsNotReadyMessage: messages.attachmentsBlocked,
    onInterrupt,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  };
  return {
    items: queuedFollowups,
    editingSession,
    hasUnsentDraft,
    pauseReason,
    pendingImmediateItemId,
    canSendNow: !activeTurnRunning || canInterrupt,
    onEnqueue: () =>
      enqueueComposerFollowup({
        threadId,
        editorHandle: composerEditorRef.current,
        hasPendingProviderSwitch,
        onCompact,
        messages,
      }),
    onSendNow: (id) =>
      sendQueuedFollowupNow({ ...dispatchContext, itemId: id }),
    onSendNowFromComposer: () =>
      sendComposerFollowupNow({
        ...dispatchContext,
        editorHandle: composerEditorRef.current,
        onCompact,
        messages,
      }),
    onResumeQueue: () => resumePausedFollowupQueue(dispatchContext),
    onEdit: (id) =>
      beginQueuedFollowupEdit({
        threadId,
        itemId: id,
        editorHandle: composerEditorRef.current,
      }),
    onSaveEdit: () =>
      finishQueuedFollowupEditInComposer({
        threadId,
        mode: "save",
        editorHandle: composerEditorRef.current,
        resumeIdleAfterInvalidSave: !activeTurnRunning,
        attachmentsNotReadyMessage: messages.attachmentsBlocked,
      }),
    onCancelEdit: () =>
      finishQueuedFollowupEditInComposer({
        threadId,
        mode: "cancel",
        editorHandle: composerEditorRef.current,
      }),
    onReorder: (id, direction) =>
      reorderQueuedFollowupInComposer({
        threadId,
        itemId: id,
        direction,
        resumeIdleIfPaused: !activeTurnRunning,
      }),
    onRemove: (id) =>
      removeQueuedFollowupFromComposer({
        threadId,
        itemId: id,
        editorHandle: composerEditorRef.current,
        resumeIdleIfPaused: !activeTurnRunning,
      }),
  };
}

// Subscribes to live thread projection snapshots and transition effects to auto-flush queued follow-ups.
function useFollowupAutoFlush(params: {
  threadId: string;
  turns: readonly Turn[];
  snapshotHydrated: boolean;
  activeTurnRunning: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  hasPendingProviderSwitch: boolean;
  queuedCount: number;
  isEditing: boolean;
  wasBusy: boolean;
  hasPendingImmediate: boolean;
  onSendDirectPrompt: DirectFollowupSender;
  onInvalidQueuedItem: (
    item: QueuedFollowupItem,
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
}) {
  const {
    threadId,
    turns,
    snapshotHydrated,
    activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    queuedCount,
    isEditing,
    wasBusy,
    hasPendingImmediate,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  } = params;

  const projectionDriverParamsRef = useRef({
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  });
  projectionDriverParamsRef.current = {
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  };

  useEffect(() => {
    return threadProjectionStore.subscribe((next, prev) => {
      const entry = next.projections[threadId];
      if (
        !entry?.snapshot ||
        entry.snapshot === prev.projections[threadId]?.snapshot
      ) {
        return;
      }
      flushFollowupFromProjectionSnapshot({
        threadId,
        snapshot: entry.snapshot,
        ...projectionDriverParamsRef.current,
      });
    });
  }, [threadId]);

  useEffect(() => {
    if (isEditing && !activeTurnRunning && !hasPendingImmediate) return;
    if (!activeTurnRunning && !wasBusy && !hasPendingImmediate) return;
    flushQueuedFollowupOnTransition({
      threadId,
      turns,
      snapshotHydrated,
      activeTurnRunning,
      isArchived,
      exitSettling,
      hasPendingRequests,
      hasPendingProviderSwitch,
      queuedCount,
      onSendDirectPrompt,
      onInvalidQueuedItem,
    });
  }, [
    activeTurnRunning,
    exitSettling,
    hasPendingImmediate,
    hasPendingProviderSwitch,
    hasPendingRequests,
    isArchived,
    isEditing,
    onInvalidQueuedItem,
    onSendDirectPrompt,
    queuedCount,
    snapshotHydrated,
    threadId,
    turns,
    wasBusy,
  ]);
}

export interface UseThreadDailyDriverParams {
  threadId: string;
  workspaceId: string | null;
  worktreePath: string | null;
  turns: readonly Turn[];
  snapshotHydrated: boolean;
  activeTurnRunning: boolean;
  canInterrupt?: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  hasPendingProviderSwitch?: boolean;
  hasUnsentDraft?: boolean;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  onInterrupt?: FollowupInterruptHandler;
  onSendDirectPrompt: DirectFollowupSender;
}

// Subscribes to per-thread follow-up queue store slices needed by the daily-driver hook.
function useFollowupQueueSlice(threadId: string) {
  const queuedFollowups = useFollowupQueueStore(
    (state) => state.queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE,
  );
  const editingSession = useFollowupQueueStore(
    (state) => state.editingByThread[threadId] ?? null,
  );
  const pauseReason = useFollowupQueueStore(
    (state) => state.pauseReasonByThread[threadId] ?? null,
  );
  const pendingImmediateItemId = useFollowupQueueStore(
    (state) => state.pendingImmediateItemIdByThread[threadId] ?? null,
  );
  const hasPendingOverflow = useFollowupQueueStore((state) =>
    Boolean(state.pendingImmediateOverflowByThread[threadId]),
  );
  const wasBusy = useFollowupQueueStore((state) =>
    Boolean(state.wasBusyByThread[threadId]),
  );
  return {
    queuedFollowups,
    editingSession,
    pauseReason,
    pendingImmediateItemId,
    hasPendingOverflow,
    wasBusy,
  };
}

// React hook managing per-thread bounded follow-up queue, isolated editing, auto-dispatch, and draft-safe edit-and-resend.
export function useThreadDailyDriver(params: UseThreadDailyDriverParams) {
  const { t } = useTranslation();
  const promptHistory = useMemo(
    () => buildThreadPromptHistory(params.turns),
    [params.turns],
  );
  const slice = useFollowupQueueSlice(params.threadId);
  const canInterrupt = params.canInterrupt ?? false;
  const hasPendingProviderSwitch = params.hasPendingProviderSwitch ?? false;
  const hasUnsentDraft = params.hasUnsentDraft ?? false;

  const handleInvalidQueuedItem = useCallback(
    (
      item: QueuedFollowupItem,
      invalidCount: number,
      validations: readonly WorkspaceReferenceValidation[],
    ) => {
      beginQueuedFollowupEdit({
        threadId: params.threadId,
        itemId: item.id,
        editorHandle: params.composerEditorRef.current,
        invalidValidations: validations,
        invalidErrorMessage: t("composer.invalidReferencesBlocked", {
          count: invalidCount,
        }),
      });
    },
    [params.composerEditorRef, params.threadId, t],
  );

  const editAndResend = useEditAndResendControls({
    threadId: params.threadId,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    composerEditorRef: params.composerEditorRef,
    attachmentsNoticeMessage: t("thread.editAndResendAttachmentsNotice"),
  });

  useFollowupAutoFlush({
    threadId: params.threadId,
    turns: params.turns,
    snapshotHydrated: params.snapshotHydrated,
    activeTurnRunning: params.activeTurnRunning,
    isArchived: params.isArchived,
    exitSettling: params.exitSettling,
    hasPendingRequests: params.hasPendingRequests,
    hasPendingProviderSwitch,
    queuedCount: slice.queuedFollowups.length,
    isEditing: slice.editingSession !== null,
    wasBusy: slice.wasBusy,
    hasPendingImmediate:
      slice.pendingImmediateItemId !== null || slice.hasPendingOverflow,
    onSendDirectPrompt: params.onSendDirectPrompt,
    onInvalidQueuedItem: handleInvalidQueuedItem,
  });

  const followupQueue = useMemo<ThreadFollowupQueueControls>(
    () =>
      buildThreadFollowupQueueControls({
        threadId: params.threadId,
        ...slice,
        hasUnsentDraft,
        activeTurnRunning: params.activeTurnRunning,
        canInterrupt,
        isArchived: params.isArchived,
        exitSettling: params.exitSettling,
        hasPendingRequests: params.hasPendingRequests,
        hasPendingProviderSwitch,
        composerEditorRef: params.composerEditorRef,
        onCompact: params.onCompact,
        onInterrupt: params.onInterrupt,
        onSendDirectPrompt: params.onSendDirectPrompt,
        onInvalidQueuedItem: handleInvalidQueuedItem,
        messages: {
          providerSwitchBlocked: t("thread.followupProviderSwitchBlocked"),
          attachmentsBlocked: t("thread.followupAttachmentsBlocked"),
          queueFull: t("thread.followupQueueFull", {
            max: MAX_QUEUED_FOLLOWUPS,
          }),
        },
      }),
    [
      canInterrupt,
      handleInvalidQueuedItem,
      hasPendingProviderSwitch,
      hasUnsentDraft,
      params.activeTurnRunning,
      params.composerEditorRef,
      params.exitSettling,
      params.hasPendingRequests,
      params.isArchived,
      params.onCompact,
      params.onInterrupt,
      params.onSendDirectPrompt,
      params.threadId,
      slice,
      t,
    ],
  );

  return { promptHistory, followupQueue, ...editAndResend };
}
