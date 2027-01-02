/**
 * React hook orchestrating per-thread prompt history recall, Runtime-backed follow-up queue controls,
 * isolated edit-slot actions, and draft-safe edit-and-resend.
 */

import type { Turn } from "@pamu/contracts";
import { type RefObject, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useThreadStructuralProjection } from "@/agent/projection";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { useEditAndResendControls } from "./editAndResend";
import {
  beginQueuedFollowupEdit,
  enqueueComposerFollowup,
  type FollowupDispatchContext,
  type FollowupEnqueueMessages,
  finishQueuedFollowupEditInComposer,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowupInComposer,
  resumePausedFollowupQueue,
  sendComposerFollowupNow,
  sendQueuedFollowupNow,
  steerActiveTurnFromComposer,
} from "./followupQueueOperations";
import {
  EMPTY_FOLLOWUP_QUEUE,
  type FollowupQueuePauseReason,
  MAX_QUEUED_FOLLOWUPS_PER_THREAD,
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
  canSteerActiveTurn: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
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
    pauseReason,
    pendingImmediateItemId,
    activeTurnRunning,
    canInterrupt,
    canSteerActiveTurn,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    composerEditorRef,
    onCompact,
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
  };
  return {
    items: queuedFollowups,
    editingSession,
    hasUnsentDraft,
    pauseReason,
    pendingImmediateItemId,
    canSendNow: !activeTurnRunning || canInterrupt,
    canSteerActiveTurn,
    onEnqueue: () => {
      void enqueueComposerFollowup({
        threadId,
        editorHandle: composerEditorRef.current,
        hasPendingProviderSwitch,
        onCompact,
        messages,
      });
    },
    onSendNow: (id) => {
      void sendQueuedFollowupNow({ ...dispatchContext, itemId: id });
    },
    onSendNowFromComposer: () => {
      void sendComposerFollowupNow({
        ...dispatchContext,
        editorHandle: composerEditorRef.current,
        onCompact,
        messages,
      });
    },
    onSteerFromComposer: () => {
      void steerActiveTurnFromComposer({
        ...dispatchContext,
        editorHandle: composerEditorRef.current,
        onCompact,
        messages,
      });
    },
    onResumeQueue: () => {
      void resumePausedFollowupQueue({
        threadId,
        getEditorHandle: () => composerEditorRef.current,
      });
    },
    onEdit: (id) => {
      beginQueuedFollowupEdit({
        threadId,
        itemId: id,
        editorHandle: composerEditorRef.current,
      });
    },
    onSaveEdit: () => {
      void finishQueuedFollowupEditInComposer({
        threadId,
        mode: "save",
        editorHandle: composerEditorRef.current,
        attachmentsNotReadyMessage: messages.attachmentsBlocked,
      });
    },
    onCancelEdit: () => {
      void finishQueuedFollowupEditInComposer({
        threadId,
        mode: "cancel",
        editorHandle: composerEditorRef.current,
      });
    },
    onReorder: (id, direction) => {
      void reorderQueuedFollowupInComposer({ threadId, itemId: id, direction });
    },
    onRemove: (id) => {
      void removeQueuedFollowupFromComposer({
        threadId,
        itemId: id,
        editorHandle: composerEditorRef.current,
      });
    },
  };
}

export interface UseThreadDailyDriverParams {
  threadId: string;
  workspaceId: string | null;
  worktreePath: string | null;
  turns: readonly Turn[];
  activeTurnRunning: boolean;
  canInterrupt?: boolean;
  canSteerActiveTurn?: boolean;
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
}

// React hook managing per-thread Runtime-backed follow-up queue controls, isolated editing, and edit-and-resend.
export function useThreadDailyDriver(params: UseThreadDailyDriverParams) {
  const { t } = useTranslation();
  const promptHistory = useMemo(
    () => buildThreadPromptHistory(params.turns),
    [params.turns],
  );
  const projection = useThreadStructuralProjection(params.threadId);
  const editingSession = useFollowupQueueStore(
    (state) => state.editingByThread[params.threadId] ?? null,
  );
  const queuedFollowups =
    projection?.snapshot?.queuedFollowups ?? EMPTY_FOLLOWUP_QUEUE;
  const pauseReason = projection?.snapshot?.followupPauseReason ?? null;
  const pendingImmediateItemId =
    projection?.snapshot?.pendingImmediateFollowupId ?? null;
  const canInterrupt = params.canInterrupt ?? false;
  const canSteerActiveTurn = params.canSteerActiveTurn ?? false;
  const hasPendingProviderSwitch = params.hasPendingProviderSwitch ?? false;
  const hasUnsentDraft = params.hasUnsentDraft ?? false;

  const editAndResend = useEditAndResendControls({
    threadId: params.threadId,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    composerEditorRef: params.composerEditorRef,
    attachmentsNoticeMessage: t("thread.editAndResendAttachmentsNotice"),
  });

  const followupQueue = useMemo<ThreadFollowupQueueControls>(
    () =>
      buildThreadFollowupQueueControls({
        threadId: params.threadId,
        queuedFollowups,
        editingSession,
        hasUnsentDraft,
        pauseReason,
        pendingImmediateItemId,
        activeTurnRunning: params.activeTurnRunning,
        canInterrupt,
        canSteerActiveTurn,
        isArchived: params.isArchived,
        exitSettling: params.exitSettling,
        hasPendingRequests: params.hasPendingRequests,
        hasPendingProviderSwitch,
        composerEditorRef: params.composerEditorRef,
        onCompact: params.onCompact,
        messages: {
          providerSwitchBlocked: t("thread.followupProviderSwitchBlocked"),
          attachmentsBlocked: t("thread.followupAttachmentsBlocked"),
          queueFull: t("thread.followupQueueFull", {
            max: MAX_QUEUED_FOLLOWUPS_PER_THREAD,
          }),
        },
      }),
    [
      canInterrupt,
      canSteerActiveTurn,
      editingSession,
      hasPendingProviderSwitch,
      hasUnsentDraft,
      params.activeTurnRunning,
      params.composerEditorRef,
      params.exitSettling,
      params.hasPendingRequests,
      params.isArchived,
      params.onCompact,
      params.threadId,
      pauseReason,
      pendingImmediateItemId,
      queuedFollowups,
      t,
    ],
  );

  return { promptHistory, followupQueue, ...editAndResend };
}
