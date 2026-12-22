/**
 * React hook orchestrating per-thread prompt history recall, bounded follow-up queue controls,
 * isolated edit-slot actions, projection-driven auto-flush, and edit-and-resend.
 */

import type { Turn, WorkspaceReferenceValidation } from "@pamu/contracts";
import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { useDraftStore } from "@/state";
import {
  beginQueuedFollowupEdit,
  type DirectFollowupSender,
  enqueueComposerFollowup,
  type FollowupEnqueueMessages,
  finishQueuedFollowupEditInComposer,
  flushFollowupFromProjectionSnapshot,
  flushQueuedFollowupOnTransition,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowupInComposer,
} from "./followupQueueOperations";
import {
  buildThreadPromptHistory,
  EMPTY_FOLLOWUP_QUEUE,
  MAX_QUEUED_FOLLOWUPS,
  type QueuedFollowupEditSession,
  type QueuedFollowupItem,
  type ThreadFollowupQueueControls,
  useFollowupQueueStore,
} from "./followupQueueStore";

// Builds the memoized follow-up queue action controls bound to one thread's composer editor.
function buildThreadFollowupQueueControls(params: {
  threadId: string;
  queuedFollowups: readonly QueuedFollowupItem[];
  editingSession: QueuedFollowupEditSession | null;
  hasUnsentDraft: boolean;
  activeTurnRunning: boolean;
  hasPendingProviderSwitch: boolean;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  messages: FollowupEnqueueMessages;
}): ThreadFollowupQueueControls {
  const {
    threadId,
    queuedFollowups,
    editingSession,
    hasUnsentDraft,
    activeTurnRunning,
    hasPendingProviderSwitch,
    composerEditorRef,
    onCompact,
    messages,
  } = params;
  return {
    items: queuedFollowups,
    editingSession,
    hasUnsentDraft,
    onEnqueue: () =>
      enqueueComposerFollowup({
        threadId,
        editorHandle: composerEditorRef.current,
        hasPendingProviderSwitch,
        onCompact,
        messages,
      }),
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
    if (isEditing && !activeTurnRunning) return;
    if (!activeTurnRunning && !wasBusy) return;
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

// React hook managing per-thread bounded follow-up queue, isolated editing, auto-dispatch, and edit-and-resend.
export function useThreadDailyDriver(params: {
  threadId: string;
  turns: readonly Turn[];
  snapshotHydrated: boolean;
  activeTurnRunning: boolean;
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
  onSendDirectPrompt: DirectFollowupSender;
}) {
  const {
    threadId,
    turns,
    snapshotHydrated,
    activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch = false,
    hasUnsentDraft = false,
    composerEditorRef,
    onCompact,
    onSendDirectPrompt,
  } = params;
  const { t } = useTranslation();
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const promptHistory = useMemo(() => buildThreadPromptHistory(turns), [turns]);
  const queuedFollowups = useFollowupQueueStore(
    (state) => state.queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE,
  );
  const editingSession = useFollowupQueueStore(
    (state) => state.editingByThread[threadId] ?? null,
  );
  const wasBusy = useFollowupQueueStore((state) =>
    Boolean(state.wasBusyByThread[threadId]),
  );

  const handleInvalidQueuedItem = useCallback(
    (
      item: QueuedFollowupItem,
      invalidCount: number,
      validations: readonly WorkspaceReferenceValidation[],
    ) => {
      beginQueuedFollowupEdit({
        threadId,
        itemId: item.id,
        editorHandle: composerEditorRef.current,
        invalidValidations: validations,
        invalidErrorMessage: t("composer.invalidReferencesBlocked", {
          count: invalidCount,
        }),
      });
    },
    [composerEditorRef, t, threadId],
  );

  const handleEditAndResend = useCallback(
    (prompt: string) => {
      setThreadDraft(threadId, prompt, null);
      composerEditorRef.current?.setText(prompt);
      composerEditorRef.current?.focus();
    },
    [composerEditorRef, setThreadDraft, threadId],
  );

  useFollowupAutoFlush({
    threadId,
    turns,
    snapshotHydrated,
    activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    queuedCount: queuedFollowups.length,
    isEditing: editingSession !== null,
    wasBusy,
    onSendDirectPrompt,
    onInvalidQueuedItem: handleInvalidQueuedItem,
  });

  const followupQueue = useMemo<ThreadFollowupQueueControls>(
    () =>
      buildThreadFollowupQueueControls({
        threadId,
        queuedFollowups,
        editingSession,
        hasUnsentDraft,
        activeTurnRunning,
        hasPendingProviderSwitch,
        composerEditorRef,
        onCompact,
        messages: {
          providerSwitchBlocked: t("thread.followupProviderSwitchBlocked"),
          attachmentsBlocked: t("thread.followupAttachmentsBlocked"),
          queueFull: t("thread.followupQueueFull", {
            max: MAX_QUEUED_FOLLOWUPS,
          }),
        },
      }),
    [
      activeTurnRunning,
      composerEditorRef,
      editingSession,
      hasPendingProviderSwitch,
      hasUnsentDraft,
      onCompact,
      queuedFollowups,
      t,
      threadId,
    ],
  );

  return {
    promptHistory,
    followupQueue,
    handleEditAndResend,
  };
}
