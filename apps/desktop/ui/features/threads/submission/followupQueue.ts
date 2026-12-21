/**
 * Composer follow-up queue dispatch, isolated edit-slot controller, invalid-reference reflow,
 * and `useThreadDailyDriver` React hook coordinating auto-flush across streaming turns.
 */

import type {
  ThreadSnapshot,
  Turn,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cancelStagedAttachment } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
} from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { parseCompactSlashCommand } from "@/features/threads/composer-editor/slashCommandHelpers";
import { appToast, snapshotHasActiveTurn, useDraftStore } from "@/state";
import {
  buildThreadPromptHistory,
  EMPTY_FOLLOWUP_QUEUE,
  followupEditAttachmentScope,
  MAX_QUEUED_FOLLOWUPS,
  type QueuedFollowupItem,
  type QueuedFollowupPayload,
  type ThreadFollowupQueueControls,
  useFollowupQueueStore,
} from "./followupQueueStore";
import {
  buildComposerRichDraftFallback,
  type DirectPromptSendExtras,
  type DirectPromptSendOutcome,
} from "./submissionRecovery";
import { readComposerSubmissionSnapshot } from "./turnSubmission";

export interface FollowupEnqueueMessages {
  providerSwitchBlocked: string;
  attachmentsBlocked: string;
  queueFull: string;
}

export type DirectFollowupSender = (
  prompt: string,
  references?: readonly WorkspaceReference[],
  extras?: DirectPromptSendExtras,
) => Promise<DirectPromptSendOutcome>;

// Cancels staged disk files for attachments not retained in `keepStagedIds`.
function cancelDetachedStagedAttachments(
  candidates: readonly ComposerAttachmentItem[],
  keepStagedIds: ReadonlySet<string>,
): void {
  for (const item of candidates) {
    if (!keepStagedIds.has(item.stagedId)) {
      void cancelStagedAttachment(item.stagedId).catch(() => {});
    }
  }
}

// Reloads the thread's untouched real unsent draft back into the mounted Lexical editor.
function reloadPersistedDraftIntoEditor(
  threadId: string,
  editorHandle?: ComposerEditorHandle | null,
): void {
  if (!editorHandle) return;
  const drafts = useDraftStore.getState();
  const realText = drafts.threadDrafts[threadId] ?? "";
  const realRichDraft = drafts.threadRichDrafts[threadId] ?? null;
  editorHandle.loadDraft({
    text: realText,
    richDraft: realRichDraft,
    references: realRichDraft?.references ?? [],
  });
}

// Loads a queued follow-up into the isolated edit slot without modifying the persisted unsent draft or its attachments.
export function beginQueuedFollowupEdit(params: {
  threadId: string;
  itemId: string;
  editorHandle?: ComposerEditorHandle | null;
  invalidValidations?: readonly WorkspaceReferenceValidation[];
  invalidErrorMessage?: string | null;
}): boolean {
  const {
    threadId,
    itemId,
    editorHandle,
    invalidValidations,
    invalidErrorMessage,
  } = params;
  const store = useFollowupQueueStore.getState();
  const existingEdit = store.editingByThread[threadId];
  if (
    existingEdit?.editingItemId === itemId &&
    (!invalidValidations || invalidValidations.length === 0)
  ) {
    editorHandle?.focus();
    return true;
  }

  const editScope = followupEditAttachmentScope(threadId);
  if (existingEdit && existingEdit.editingItemId !== itemId) {
    const previousEditItems =
      useComposerAttachmentStore.getState().scopes[editScope] ?? [];
    const originalIds = new Set(
      existingEdit.originalAttachments.map((att) => att.stagedId),
    );
    cancelDetachedStagedAttachments(previousEditItems, originalIds);
  }

  const target = store.startEditing(threadId, itemId, invalidValidations);
  if (!target) return false;

  useComposerAttachmentStore
    .getState()
    .replaceScopeItems(editScope, target.attachments ?? [], {
      protectExistingStagedIds: true,
    });
  const loaded =
    editorHandle?.loadDraft({
      text: target.text,
      richDraft: target.richDraft ?? null,
      references: target.references ?? [],
      validations: invalidValidations,
    }) ?? null;
  if (loaded) {
    store.updateEditingDraft(threadId, loaded.text, {
      editorStateJson: loaded.editorStateJson,
      references: loaded.references,
    });
  }
  useDraftStore
    .getState()
    .setThreadSendError(threadId, invalidErrorMessage ?? null);
  editorHandle?.focus();
  return true;
}

// Commits or cancels the active queued-follow-up edit slot and restores the real unsent draft into the editor.
export function finishQueuedFollowupEditInComposer(params: {
  threadId: string;
  mode: "save" | "cancel";
  editorHandle?: ComposerEditorHandle | null;
  resumeIdleAfterInvalidSave?: boolean;
  attachmentsNotReadyMessage?: string;
}): boolean {
  const {
    threadId,
    mode,
    editorHandle,
    resumeIdleAfterInvalidSave = false,
    attachmentsNotReadyMessage,
  } = params;
  const store = useFollowupQueueStore.getState();
  const existingSession = store.editingByThread[threadId] ?? null;
  if (!existingSession) return false;

  const drafts = useDraftStore.getState();
  const editScope = followupEditAttachmentScope(threadId);
  const editAttachments =
    useComposerAttachmentStore.getState().scopes[editScope] ?? [];

  let updated: QueuedFollowupPayload | undefined;
  if (mode === "save") {
    const attachmentGuard = evaluateAttachmentSubmissionGuard(editAttachments);
    if (!attachmentGuard.canSubmit) {
      if (attachmentsNotReadyMessage) {
        drafts.setThreadSendError(threadId, attachmentsNotReadyMessage);
      }
      return false;
    }
    const snapshot = readComposerSubmissionSnapshot({
      editorHandle,
      fallbackText: existingSession.draftText,
      fallbackRichDraft: existingSession.draftRichDraft,
    });
    updated = {
      text: snapshot.prompt,
      references: snapshot.references,
      richDraft: buildComposerRichDraftFallback(
        snapshot.richDraft,
        snapshot.references,
      ),
      attachments: editAttachments,
    };
  }

  const wasPausedForItem =
    store.pausedOnInvalidRefByThread[threadId] ===
      existingSession.editingItemId ||
    Boolean(existingSession.invalidValidations?.length);
  const session = store.finishEditing(threadId, mode, updated);
  if (!session) return false;

  if (mode === "save") {
    const keptIds = new Set(editAttachments.map((att) => att.stagedId));
    cancelDetachedStagedAttachments(session.originalAttachments, keptIds);
  } else {
    const originalIds = new Set(
      session.originalAttachments.map((att) => att.stagedId),
    );
    cancelDetachedStagedAttachments(editAttachments, originalIds);
  }
  useComposerAttachmentStore
    .getState()
    .clearScope(editScope, { cancelRemote: false });

  reloadPersistedDraftIntoEditor(threadId, editorHandle);
  drafts.setThreadSendError(threadId, null);

  if (mode === "save" && wasPausedForItem) {
    const nextStore = useFollowupQueueStore.getState();
    nextStore.markInvalidRefPause(threadId, null);
    if (
      resumeIdleAfterInvalidSave &&
      (nextStore.queuesByThread[threadId]?.length ?? 0) > 0
    ) {
      nextStore.setThreadBusy(threadId, true);
    }
  }
  return true;
}

// Validates and enqueues a composer snapshot (including ready attachments) or saves an active follow-up edit.
export function enqueueComposerFollowup(params: {
  threadId: string;
  editorHandle: ComposerEditorHandle | null | undefined;
  hasPendingProviderSwitch: boolean;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  messages: FollowupEnqueueMessages;
}): void {
  const {
    threadId,
    editorHandle,
    hasPendingProviderSwitch,
    onCompact,
    messages,
  } = params;
  if (useFollowupQueueStore.getState().editingByThread[threadId]) {
    finishQueuedFollowupEditInComposer({
      threadId,
      mode: "save",
      editorHandle,
      attachmentsNotReadyMessage: messages.attachmentsBlocked,
    });
    return;
  }
  const drafts = useDraftStore.getState();
  const snapshot = readComposerSubmissionSnapshot({
    editorHandle,
    fallbackText: drafts.threadDrafts[threadId] ?? "",
    fallbackRichDraft: drafts.threadRichDrafts[threadId] ?? null,
  });
  const parsedCompact = parseCompactSlashCommand(snapshot.prompt);
  if (parsedCompact !== null && onCompact) {
    void onCompact(parsedCompact.customInstructions, { fromSlash: true });
    return;
  }
  if (hasPendingProviderSwitch) {
    drafts.setThreadSendError(threadId, messages.providerSwitchBlocked);
    return;
  }
  const scopeAttachments =
    useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  const attachmentGuard = evaluateAttachmentSubmissionGuard(scopeAttachments);
  if (!attachmentGuard.canSubmit) {
    drafts.setThreadSendError(threadId, messages.attachmentsBlocked);
    return;
  }
  const outcome = useFollowupQueueStore
    .getState()
    .enqueue(threadId, snapshot.prompt, snapshot.references, {
      richDraft: buildComposerRichDraftFallback(
        snapshot.richDraft,
        snapshot.references,
      ),
      attachments: scopeAttachments,
    });
  if (outcome.added) {
    drafts.setThreadDraft(threadId, "", null);
    drafts.setThreadSendError(threadId, null);
    editorHandle?.clear();
    if (scopeAttachments.length > 0) {
      useComposerAttachmentStore.getState().replaceScopeItems(threadId, []);
    }
  } else if (outcome.reason === "full") {
    appToast.info(messages.queueFull);
  }
}

// Dispatches the oldest queued follow-up once a hydrated running thread settles into completed idle state.
export function flushQueuedFollowupOnTransition(params: {
  threadId: string;
  turns: readonly Turn[];
  snapshotHydrated: boolean;
  activeTurnRunning: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  hasPendingProviderSwitch: boolean;
  queuedCount: number;
  onSendDirectPrompt: DirectFollowupSender;
  onInvalidQueuedItem?: (
    item: QueuedFollowupItem,
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
}): void {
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
    onSendDirectPrompt,
    onInvalidQueuedItem,
  } = params;
  if (!snapshotHydrated) return;
  const store = useFollowupQueueStore.getState();
  if (activeTurnRunning) {
    store.setThreadBusy(threadId, true);
    return;
  }
  const wasBusy = Boolean(store.wasBusyByThread[threadId]);
  if (!wasBusy) return;
  if (isArchived || queuedCount === 0) {
    store.setThreadBusy(threadId, false);
    return;
  }
  // Keep `wasBusyByThread` armed across transient blockers (including active follow-up editing).
  if (
    exitSettling ||
    hasPendingRequests ||
    hasPendingProviderSwitch ||
    store.editingByThread[threadId]
  ) {
    return;
  }
  const lastTurn = turns[turns.length - 1];
  if (lastTurn?.status !== "completed") {
    store.setThreadBusy(threadId, false);
    return;
  }
  if (!store.beginDispatch(threadId)) return;
  store.setThreadBusy(threadId, false);
  const next = store.dequeue(threadId);
  if (!next) {
    store.endDispatch(threadId);
    return;
  }

  void onSendDirectPrompt(next.text, next.references ?? [], {
    richDraft: next.richDraft ?? null,
    attachments: next.attachments ?? [],
  })
    .then(
      (outcome) => {
        const nextStore = useFollowupQueueStore.getState();
        if (outcome.status === "blocked") {
          nextStore.requeueFront(threadId, next);
        } else if (outcome.status === "invalid_references") {
          nextStore.requeueFront(threadId, next);
          nextStore.markInvalidRefPause(threadId, next.id);
          onInvalidQueuedItem?.(
            next,
            outcome.invalidCount,
            outcome.validations,
          );
        } else if (nextStore.pausedOnInvalidRefByThread[threadId] === next.id) {
          nextStore.markInvalidRefPause(threadId, null);
        }
        // `status === "failed"` is already recovered losslessly or via persistent copy Toast.
      },
      () => {
        useFollowupQueueStore.getState().requeueFront(threadId, next);
      },
    )
    .finally(() => {
      useFollowupQueueStore.getState().endDispatch(threadId);
    });
}

// Evaluates one hydrated thread projection snapshot and triggers follow-up dispatch if eligible.
function flushFollowupFromProjectionSnapshot(params: {
  threadId: string;
  snapshot: ThreadSnapshot;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingProviderSwitch: boolean;
  onSendDirectPrompt: DirectFollowupSender;
  onInvalidQueuedItem?: (
    item: QueuedFollowupItem,
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
}): void {
  const {
    threadId,
    snapshot,
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  } = params;
  const queuedCount =
    useFollowupQueueStore.getState().queuesByThread[threadId]?.length ?? 0;
  flushQueuedFollowupOnTransition({
    threadId,
    turns: snapshot.turns,
    snapshotHydrated: true,
    activeTurnRunning: snapshotHasActiveTurn(snapshot),
    isArchived,
    exitSettling,
    hasPendingRequests: snapshot.requests.length > 0,
    hasPendingProviderSwitch,
    queuedCount,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  });
}

// Removes a queued follow-up item, cleans up owned staged files, restores the real draft if editing, and resumes paused queues.
export function removeQueuedFollowupFromComposer(params: {
  threadId: string;
  itemId: string;
  editorHandle?: ComposerEditorHandle | null;
  resumeIdleIfPaused?: boolean;
}): void {
  const { threadId, itemId, editorHandle, resumeIdleIfPaused = false } = params;
  const store = useFollowupQueueStore.getState();
  const wasPaused = store.pausedOnInvalidRefByThread[threadId] === itemId;
  const { removedItem, clearedEdit } = store.remove(threadId, itemId);
  const removedAttachments = removedItem?.attachments ?? [];
  cancelDetachedStagedAttachments(removedAttachments, new Set());

  if (clearedEdit) {
    const editScope = followupEditAttachmentScope(threadId);
    const editItems =
      useComposerAttachmentStore.getState().scopes[editScope] ?? [];
    const removedIds = new Set(removedAttachments.map((att) => att.stagedId));
    cancelDetachedStagedAttachments(editItems, removedIds);
    useComposerAttachmentStore
      .getState()
      .clearScope(editScope, { cancelRemote: false });
    reloadPersistedDraftIntoEditor(threadId, editorHandle);
    useDraftStore.getState().setThreadSendError(threadId, null);
  }

  if (wasPaused) {
    const nextStore = useFollowupQueueStore.getState();
    nextStore.markInvalidRefPause(threadId, null);
    if (
      resumeIdleIfPaused &&
      (nextStore.queuesByThread[threadId]?.length ?? 0) > 0
    ) {
      nextStore.setThreadBusy(threadId, true);
    }
  }
}

// Reorders a queued follow-up item and resumes an idle paused queue when a different item moves to the head.
export function reorderQueuedFollowupInComposer(params: {
  threadId: string;
  itemId: string;
  direction: "up" | "down";
  resumeIdleIfPaused?: boolean;
}): void {
  const { threadId, itemId, direction, resumeIdleIfPaused = false } = params;
  const store = useFollowupQueueStore.getState();
  store.reorder(threadId, itemId, direction);
  if (!resumeIdleIfPaused) return;
  const nextStore = useFollowupQueueStore.getState();
  const pausedId = nextStore.pausedOnInvalidRefByThread[threadId];
  const nextHead = nextStore.queuesByThread[threadId]?.[0];
  if (
    pausedId &&
    nextHead &&
    nextHead.id !== pausedId &&
    !nextStore.editingByThread[threadId]
  ) {
    nextStore.markInvalidRefPause(threadId, null);
    nextStore.setThreadBusy(threadId, true);
  }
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

  const projectionDriverParamsRef = useRef({
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
    onInvalidQueuedItem: handleInvalidQueuedItem,
  });
  projectionDriverParamsRef.current = {
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
    onInvalidQueuedItem: handleInvalidQueuedItem,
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
    if (editingSession !== null && !activeTurnRunning) return;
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
      queuedCount: queuedFollowups.length,
      onSendDirectPrompt,
      onInvalidQueuedItem: handleInvalidQueuedItem,
    });
  }, [
    activeTurnRunning,
    editingSession,
    exitSettling,
    handleInvalidQueuedItem,
    hasPendingProviderSwitch,
    hasPendingRequests,
    isArchived,
    onSendDirectPrompt,
    queuedFollowups.length,
    snapshotHydrated,
    threadId,
    turns,
    wasBusy,
  ]);

  const followupQueue = useMemo<ThreadFollowupQueueControls>(
    () => ({
      items: queuedFollowups,
      editingSession,
      hasUnsentDraft,
      onEnqueue: () =>
        enqueueComposerFollowup({
          threadId,
          editorHandle: composerEditorRef.current,
          hasPendingProviderSwitch,
          onCompact,
          messages: {
            providerSwitchBlocked: t("thread.followupProviderSwitchBlocked"),
            attachmentsBlocked: t("thread.followupAttachmentsBlocked"),
            queueFull: t("thread.followupQueueFull", {
              max: MAX_QUEUED_FOLLOWUPS,
            }),
          },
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
          attachmentsNotReadyMessage: t("thread.followupAttachmentsBlocked"),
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
