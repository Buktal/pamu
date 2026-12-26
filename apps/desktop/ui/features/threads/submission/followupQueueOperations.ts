/**
 * Composer follow-up queue dispatch, isolated edit-slot controller, and invalid-reference reflow.
 */

import type {
  ThreadSnapshot,
  Turn,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { cancelStagedAttachment } from "@/agent/client";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
} from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { parseCompactSlashCommand } from "@/features/threads/composer-editor/slashCommandHelpers";
import {
  appToast,
  snapshotHasActiveTurn,
  useDraftStore,
  useSelectionQuoteStore,
} from "@/state";
import {
  followupEditAttachmentScope,
  followupEditQuoteScope,
  MAX_QUEUED_FOLLOWUPS,
  type QueuedFollowupItem,
  type QueuedFollowupPayload,
  useFollowupQueueStore,
} from "./followupQueueStore";
import {
  buildComposerRichDraftFallback,
  type DirectPromptSendExtras,
  type DirectPromptSendOutcome,
  formatFailedSubmissionCopyText,
  isComposerDraftEmpty,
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
    skills: realRichDraft?.skills ?? [],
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
  useSelectionQuoteStore.getState().setQuoteEditMode(threadId, true);

  useComposerAttachmentStore
    .getState()
    .replaceScopeItems(editScope, target.attachments ?? [], {
      protectExistingStagedIds: true,
    });
  useSelectionQuoteStore
    .getState()
    .replaceQuotes(followupEditQuoteScope(threadId), target.quotes ?? []);
  const loaded =
    editorHandle?.loadDraft({
      text: target.text,
      richDraft: target.richDraft ?? null,
      references: target.references ?? [],
      skills: target.skills ?? target.richDraft?.skills ?? [],
      validations: invalidValidations,
    }) ?? null;
  if (loaded) {
    store.updateEditingDraft(threadId, loaded.text, {
      editorStateJson: loaded.editorStateJson,
      references: loaded.references,
      ...(loaded.skills.length > 0 ? { skills: loaded.skills } : {}),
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
  const editQuoteScope = followupEditQuoteScope(threadId);
  const editAttachments =
    useComposerAttachmentStore.getState().scopes[editScope] ?? [];
  const editQuotes =
    useSelectionQuoteStore.getState().quotesByScope[editQuoteScope] ?? [];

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
      skills: snapshot.skills ?? [],
      richDraft: buildComposerRichDraftFallback(
        snapshot.richDraft,
        snapshot.references,
        snapshot.skills,
      ),
      attachments: editAttachments,
      quotes: editQuotes,
    };
  }

  const wasPausedForItem =
    store.pausedOnInvalidRefByThread[threadId] ===
      existingSession.editingItemId ||
    Boolean(existingSession.invalidValidations?.length);
  const session = store.finishEditing(threadId, mode, updated);
  if (!session) return false;
  useSelectionQuoteStore.getState().setQuoteEditMode(threadId, false);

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
  useSelectionQuoteStore.getState().clearQuotes(editQuoteScope);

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

export type FollowupInterruptHandler =
  (() => Promise<boolean>) | (() => boolean) | (() => void);

export interface FollowupDispatchContext {
  threadId: string;
  activeTurnRunning: boolean;
  canInterrupt?: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  hasPendingProviderSwitch: boolean;
  editorHandle?: ComposerEditorHandle | null;
  getEditorHandle?: () => ComposerEditorHandle | null;
  attachmentsNotReadyMessage?: string;
  onInterrupt?: FollowupInterruptHandler;
  onSendDirectPrompt: DirectFollowupSender;
  onInvalidQueuedItem?: (
    item: QueuedFollowupItem,
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
}

// Validates and enqueues a composer snapshot (including attachments and quotes) or saves an active edit.
export function enqueueComposerFollowup(params: {
  threadId: string;
  editorHandle: ComposerEditorHandle | null | undefined;
  hasPendingProviderSwitch: boolean;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  messages: FollowupEnqueueMessages;
  routeFullToImmediateOverflow?: boolean;
}): string | null {
  const {
    threadId,
    editorHandle,
    hasPendingProviderSwitch,
    onCompact,
    messages,
    routeFullToImmediateOverflow = false,
  } = params;
  const existingEdit =
    useFollowupQueueStore.getState().editingByThread[threadId];
  if (existingEdit) {
    const saved = finishQueuedFollowupEditInComposer({
      threadId,
      mode: "save",
      editorHandle,
      attachmentsNotReadyMessage: messages.attachmentsBlocked,
    });
    return saved ? existingEdit.editingItemId : null;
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
    return null;
  }
  if (hasPendingProviderSwitch) {
    drafts.setThreadSendError(threadId, messages.providerSwitchBlocked);
    return null;
  }
  const scopeAttachments =
    useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  const scopeQuotes =
    useSelectionQuoteStore.getState().quotesByScope[threadId] ?? [];
  const attachmentGuard = evaluateAttachmentSubmissionGuard(scopeAttachments);
  if (!attachmentGuard.canSubmit) {
    drafts.setThreadSendError(threadId, messages.attachmentsBlocked);
    return null;
  }
  const store = useFollowupQueueStore.getState();
  const extras = {
    richDraft: buildComposerRichDraftFallback(
      snapshot.richDraft,
      snapshot.references,
      snapshot.skills,
    ),
    attachments: scopeAttachments,
    quotes: scopeQuotes,
  };
  const isQueueFull =
    (store.queuesByThread[threadId]?.length ?? 0) >= MAX_QUEUED_FOLLOWUPS;
  const outcome =
    routeFullToImmediateOverflow && isQueueFull
      ? store.stagePendingImmediateOverflow(
          threadId,
          snapshot.prompt,
          snapshot.references,
          extras,
        )
      : store.enqueue(threadId, snapshot.prompt, snapshot.references, extras);
  if (outcome.added) {
    drafts.setThreadDraft(threadId, "", null);
    drafts.setThreadSendError(threadId, null);
    editorHandle?.clear();
    if (scopeAttachments.length > 0) {
      useComposerAttachmentStore.getState().replaceScopeItems(threadId, []);
    }
    if (scopeQuotes.length > 0) {
      useSelectionQuoteStore.getState().clearQuotes(threadId);
    }
    return outcome.itemId ?? null;
  }
  if (outcome.reason === "full") {
    appToast.info(messages.queueFull);
  }
  return null;
}

// Dispatches one dequeued follow-up item under the single-flight dispatch lock with rollback on block/invalid refs.
function dispatchDequeuedFollowupItem(params: {
  threadId: string;
  item: QueuedFollowupItem;
  onSendDirectPrompt: DirectFollowupSender;
  onInvalidQueuedItem?: (
    item: QueuedFollowupItem,
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
}): void {
  const { threadId, item, onSendDirectPrompt, onInvalidQueuedItem } = params;
  void onSendDirectPrompt(item.text, item.references ?? [], {
    richDraft: item.richDraft ?? null,
    attachments: item.attachments ?? [],
    quotes: item.quotes ?? [],
  })
    .then(
      (outcome) => {
        const nextStore = useFollowupQueueStore.getState();
        if (outcome.status === "blocked") {
          nextStore.requeueFront(threadId, item);
          nextStore.setPauseReason(threadId, "stopped");
        } else if (outcome.status === "invalid_references") {
          nextStore.requeueFront(threadId, item);
          nextStore.markInvalidRefPause(threadId, item.id);
          onInvalidQueuedItem?.(
            item,
            outcome.invalidCount,
            outcome.validations,
          );
        } else if (nextStore.pausedOnInvalidRefByThread[threadId] === item.id) {
          nextStore.markInvalidRefPause(threadId, null);
        }
      },
      () => {
        const nextStore = useFollowupQueueStore.getState();
        nextStore.requeueFront(threadId, item);
        nextStore.setPauseReason(threadId, "failed");
      },
    )
    .finally(() => {
      useFollowupQueueStore.getState().endDispatch(threadId);
    });
}

// Dispatches the pending immediate item or oldest queued follow-up once a running thread settles.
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
    if (store.pauseReasonByThread[threadId]) {
      store.setPauseReason(threadId, null);
    }
    return;
  }
  const immediateItemId =
    store.pendingImmediateItemIdByThread[threadId] ?? null;
  const overflowItem = store.pendingImmediateOverflowByThread[threadId] ?? null;
  const wasBusy = Boolean(store.wasBusyByThread[threadId]);
  if (!wasBusy && !immediateItemId && !overflowItem) return;
  if (isArchived || (queuedCount === 0 && !overflowItem)) {
    store.setThreadBusy(threadId, false);
    store.setPendingImmediateItem(threadId, null);
    store.setPauseReason(threadId, null);
    return;
  }
  // Keep armed across transient blockers (including active follow-up editing unless sending immediately).
  if (
    exitSettling ||
    hasPendingRequests ||
    hasPendingProviderSwitch ||
    (store.editingByThread[threadId] && !immediateItemId && !overflowItem)
  ) {
    return;
  }
  const lastTurn = turns[turns.length - 1];
  if (!immediateItemId && lastTurn?.status !== "completed") {
    store.setThreadBusy(threadId, false);
    store.setPauseReason(
      threadId,
      lastTurn?.status === "failed" ? "failed" : "stopped",
    );
    return;
  }
  if (!store.beginDispatch(threadId)) return;
  store.setThreadBusy(threadId, false);
  store.setPendingImmediateItem(threadId, null);
  store.setPauseReason(threadId, null);
  const next = immediateItemId
    ? (store.dequeueById(threadId, immediateItemId) ??
      store.takePendingImmediateOverflow(threadId) ??
      store.dequeue(threadId))
    : (store.takePendingImmediateOverflow(threadId) ?? store.dequeue(threadId));
  if (!next) {
    store.endDispatch(threadId);
    return;
  }
  dispatchDequeuedFollowupItem({
    threadId,
    item: next,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  });
}

// Clears immediate promotion state and restores any unrendered overflow item after a failed interrupt.
function handleFailedImmediateInterrupt(
  threadId: string,
  itemId: string,
  getEditorHandle?: () => ComposerEditorHandle | null,
): void {
  const nextStore = useFollowupQueueStore.getState();
  if (nextStore.pendingImmediateItemIdByThread[threadId] === itemId) {
    nextStore.setPendingImmediateItem(threadId, null);
  }
  if (nextStore.pendingImmediateOverflowByThread[threadId]?.id !== itemId) {
    return;
  }
  const overflow = nextStore.takePendingImmediateOverflow(threadId);
  if (!overflow) return;
  const liveEditor = getEditorHandle?.() ?? null;
  const drafts = useDraftStore.getState();
  const currentSnapshot = readComposerSubmissionSnapshot({
    editorHandle: liveEditor,
    fallbackText: drafts.threadDrafts[threadId] ?? "",
    fallbackRichDraft: drafts.threadRichDrafts[threadId] ?? null,
  });
  const currentAttachments =
    useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  const currentQuotes =
    useSelectionQuoteStore.getState().quotesByScope[threadId] ?? [];
  if (
    isComposerDraftEmpty(
      currentSnapshot,
      currentAttachments,
      currentQuotes.length,
    )
  ) {
    const skills = overflow.skills ?? overflow.richDraft?.skills ?? [];
    const references = overflow.references ?? [];
    const loaded =
      liveEditor?.loadDraft({
        text: overflow.text,
        richDraft: overflow.richDraft ?? null,
        references,
        skills,
      }) ?? null;
    drafts.setThreadDraft(
      threadId,
      loaded ? loaded.text : overflow.text,
      loaded
        ? {
            editorStateJson: loaded.editorStateJson,
            references: loaded.references,
            ...(loaded.skills.length > 0 ? { skills: loaded.skills } : {}),
          }
        : (overflow.richDraft ??
            buildComposerRichDraftFallback(null, references, skills)),
    );
    if (overflow.attachments && overflow.attachments.length > 0) {
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(threadId, overflow.attachments, {
          protectExistingStagedIds: true,
        });
    }
    if (overflow.quotes && overflow.quotes.length > 0) {
      useSelectionQuoteStore
        .getState()
        .replaceQuotes(threadId, overflow.quotes);
    }
    return;
  }
  appToast.error(
    formatFailedSubmissionCopyText({
      prompt: overflow.text,
      richDraft: overflow.richDraft ?? null,
      references: overflow.references ?? [],
      skills: overflow.skills ?? overflow.richDraft?.skills ?? [],
      attachments: overflow.attachments ?? [],
      quotes: overflow.quotes ?? [],
    }),
  );
}

// Immediately dispatches a queued follow-up item when idle/paused, or interrupts the active turn and promotes it next.
export function sendQueuedFollowupNow(
  params: FollowupDispatchContext & { itemId: string },
): void {
  const {
    threadId,
    itemId,
    activeTurnRunning,
    canInterrupt = true,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    editorHandle,
    getEditorHandle,
    attachmentsNotReadyMessage,
    onInterrupt,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  } = params;
  const resolvedEditor = getEditorHandle?.() ?? editorHandle;
  if (
    isArchived ||
    exitSettling ||
    hasPendingRequests ||
    hasPendingProviderSwitch
  ) {
    return;
  }
  if (activeTurnRunning && !canInterrupt) {
    return;
  }
  const store = useFollowupQueueStore.getState();
  if (store.editingByThread[threadId]?.editingItemId === itemId) {
    const saved = finishQueuedFollowupEditInComposer({
      threadId,
      mode: "save",
      editorHandle: resolvedEditor,
      attachmentsNotReadyMessage,
    });
    if (!saved) return;
  }
  const latestStore = useFollowupQueueStore.getState();
  latestStore.setPauseReason(threadId, null);
  latestStore.markInvalidRefPause(threadId, null);
  if (activeTurnRunning) {
    latestStore.setPendingImmediateItem(threadId, itemId);
    latestStore.setThreadBusy(threadId, true);
    const interruptResult = onInterrupt?.();
    if (interruptResult !== undefined) {
      const resolveEditor = getEditorHandle ?? (() => editorHandle ?? null);
      void Promise.resolve(interruptResult).then(
        (ok) => {
          if (ok === false) {
            handleFailedImmediateInterrupt(threadId, itemId, resolveEditor);
          }
        },
        () => {
          handleFailedImmediateInterrupt(threadId, itemId, resolveEditor);
        },
      );
    }
    return;
  }
  if (!latestStore.beginDispatch(threadId)) return;
  const item = latestStore.dequeueById(threadId, itemId);
  if (!item) {
    latestStore.endDispatch(threadId);
    return;
  }
  dispatchDequeuedFollowupItem({
    threadId,
    item,
    onSendDirectPrompt,
    onInvalidQueuedItem,
  });
}

// Stages the active composer draft into the queue and immediately promotes it ahead of remaining items.
export function sendComposerFollowupNow(
  params: FollowupDispatchContext & {
    onCompact?: (
      customInstructions?: string | null,
      options?: { fromSlash?: boolean },
    ) => Promise<boolean> | boolean;
    messages: FollowupEnqueueMessages;
  },
): void {
  const itemId = enqueueComposerFollowup({
    threadId: params.threadId,
    editorHandle: params.getEditorHandle?.() ?? params.editorHandle,
    hasPendingProviderSwitch: params.hasPendingProviderSwitch,
    onCompact: params.onCompact,
    messages: params.messages,
    routeFullToImmediateOverflow: true,
  });
  if (!itemId) return;
  sendQueuedFollowupNow({ ...params, itemId });
}

// Clears paused queue state and dispatches the oldest queued follow-up immediately when idle.
export function resumePausedFollowupQueue(
  params: FollowupDispatchContext,
): void {
  const store = useFollowupQueueStore.getState();
  store.setPauseReason(params.threadId, null);
  store.markInvalidRefPause(params.threadId, null);
  if (params.activeTurnRunning) return;
  const headId =
    store.pendingImmediateOverflowByThread[params.threadId]?.id ??
    store.queuesByThread[params.threadId]?.[0]?.id;
  if (!headId) return;
  sendQueuedFollowupNow({ ...params, itemId: headId });
}

// Evaluates one hydrated thread projection snapshot and triggers follow-up dispatch if eligible.
export function flushFollowupFromProjectionSnapshot(params: {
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
    useSelectionQuoteStore.getState().setQuoteEditMode(threadId, false);
    const editScope = followupEditAttachmentScope(threadId);
    const editItems =
      useComposerAttachmentStore.getState().scopes[editScope] ?? [];
    const removedIds = new Set(removedAttachments.map((att) => att.stagedId));
    cancelDetachedStagedAttachments(editItems, removedIds);
    useComposerAttachmentStore
      .getState()
      .clearScope(editScope, { cancelRemote: false });
    useSelectionQuoteStore
      .getState()
      .clearQuotes(followupEditQuoteScope(threadId));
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
