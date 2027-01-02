/**
 * Runtime-backed follow-up queue IPC operations and isolated inline edit-slot controller.
 */

import type {
  FollowupReorderDirection,
  ThreadFollowupQueueState,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import {
  cancelStagedAttachment,
  enqueueThreadFollowup,
  promoteThreadFollowup,
  removeThreadFollowup,
  reorderThreadFollowup,
  resumeThreadFollowups,
  setThreadFollowupEditing,
  steerTurn,
  updateThreadFollowup,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { threadProjectionStore } from "@/agent/projection";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
  toTurnAttachmentMetas,
} from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import {
  isLeadingSlashCommandPrompt,
  parseCompactSlashCommand,
} from "@/features/threads/composer-editor/slashCommandHelpers";
import { extractErrorMessage } from "@/i18n";
import { serializePromptWithQuotes } from "@/lib/selection-quotes";
import { appToast, useDraftStore, useSelectionQuoteStore } from "@/state";
import {
  EMPTY_FOLLOWUP_QUEUE,
  followupEditAttachmentScope,
  followupEditQuoteScope,
  mapClaimedAttachmentToComposerItem,
  type QueuedFollowupItem,
  useFollowupQueueStore,
} from "./followupQueueStore";
import {
  buildComposerRichDraftFallback,
  isSubmissionPayloadEmpty,
} from "./submissionRecovery";
import { readComposerSubmissionSnapshot } from "./turnSubmission";

const inFlightFollowupOps = new Set<string>();
const pendingEditStartByThread = new Map<string, Promise<unknown>>();

// Awaits any in-flight `setThreadFollowupEditing(true)` RPC so a subsequent release cannot race ahead.
async function awaitPendingEditStart(threadId: string): Promise<void> {
  const pending = pendingEditStartByThread.get(threadId);
  if (!pending) return;
  await pending.catch(() => {});
  if (pendingEditStartByThread.get(threadId) === pending) {
    pendingEditStartByThread.delete(threadId);
  }
}

// Releases the backend follow-up edit lock strictly after any in-flight edit-start RPC settles.
async function releaseFollowupEditLock(threadId: string): Promise<void> {
  await awaitPendingEditStart(threadId);
  try {
    const released = await setThreadFollowupEditing({
      threadId,
      editing: false,
    });
    syncQueueState(threadId, released);
  } catch {
    // Edit pause is transient in Runtime memory and clears automatically on stream disconnect.
  }
}

export interface FollowupEnqueueMessages {
  providerSwitchBlocked: string;
  attachmentsBlocked: string;
  queueFull: string;
}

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
}

// Reads the projected persisted follow-up queue items for one thread.
function getQueuedFollowups(threadId: string): readonly QueuedFollowupItem[] {
  return (
    threadProjectionStore.getState().projections[threadId]?.snapshot
      ?.queuedFollowups ?? EMPTY_FOLLOWUP_QUEUE
  );
}

// Applies a Runtime-returned queue state snapshot directly into the thread projection without changing `seq`.
function syncQueueState(
  threadId: string,
  nextState: ThreadFollowupQueueState,
): void {
  threadProjectionStore.getState().applyFollowupQueueState(threadId, nextState);
}

// Cancels staged disk files only for items NOT owned as already-claimed follow-up attachments.
function cancelNonClaimedStagedAttachments(
  candidates: readonly ComposerAttachmentItem[],
  originalClaimedIds: ReadonlySet<string>,
): void {
  for (const item of candidates) {
    if (!originalClaimedIds.has(item.stagedId)) {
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

// Tears down the isolated edit slot, optionally cancelling non-claimed staged attachments, and restores the real draft.
function teardownEditSlot(params: {
  threadId: string;
  editorHandle?: ComposerEditorHandle | null;
  cancelNewAttachments: boolean;
}): void {
  const { threadId, editorHandle, cancelNewAttachments } = params;
  const editScope = followupEditAttachmentScope(threadId);
  const editAttachments =
    useComposerAttachmentStore.getState().scopes[editScope] ?? [];
  const session = useFollowupQueueStore.getState().finishEditing(threadId);
  if (cancelNewAttachments) {
    cancelNonClaimedStagedAttachments(
      editAttachments,
      new Set(session?.originalClaimedIds ?? []),
    );
  }
  useComposerAttachmentStore
    .getState()
    .clearScope(editScope, { cancelRemote: false });
  useSelectionQuoteStore
    .getState()
    .clearQuotes(followupEditQuoteScope(threadId));
  reloadPersistedDraftIntoEditor(threadId, editorHandle);
  useDraftStore.getState().setThreadSendError(threadId, null);
}

// Loads a queued follow-up into the isolated edit slot without modifying the persisted unsent draft.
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
  if (inFlightFollowupOps.has(threadId)) return false;
  const store = useFollowupQueueStore.getState();
  const existingEdit = store.editingByThread[threadId];
  if (
    existingEdit?.editingItemId === itemId &&
    (!invalidValidations || invalidValidations.length === 0)
  ) {
    editorHandle?.focus();
    return true;
  }

  const target = getQueuedFollowups(threadId).find(
    (item) => item.id === itemId,
  );
  if (!target) return false;

  const editScope = followupEditAttachmentScope(threadId);
  if (existingEdit && existingEdit.editingItemId !== itemId) {
    const previousEditItems =
      useComposerAttachmentStore.getState().scopes[editScope] ?? [];
    cancelNonClaimedStagedAttachments(
      previousEditItems,
      new Set(existingEdit.originalClaimedIds),
    );
  }

  const nextSession = store.startEditing(threadId, target, invalidValidations);
  const editItems = target.attachments.map((meta, idx) =>
    mapClaimedAttachmentToComposerItem(meta, idx),
  );
  useComposerAttachmentStore
    .getState()
    .replaceScopeItems(editScope, editItems, {
      protectExistingStagedIds: true,
    });
  useSelectionQuoteStore
    .getState()
    .replaceQuotes(
      followupEditQuoteScope(threadId),
      nextSession.originalQuotes,
    );
  const loaded =
    editorHandle?.loadDraft({
      text: nextSession.draftText,
      richDraft: nextSession.draftRichDraft,
      references: target.references,
      skills: target.skills,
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

  const priorEditStart = pendingEditStartByThread.get(threadId);
  const requestEditStart = () =>
    setThreadFollowupEditing({ threadId, editing: true });
  const editStartPromise = (
    priorEditStart ? priorEditStart.then(requestEditStart) : requestEditStart()
  )
    .then((nextState) => {
      if (
        useFollowupQueueStore.getState().editingByThread[threadId]
          ?.editingItemId === itemId
      ) {
        syncQueueState(threadId, nextState);
      }
    })
    .catch(() => {})
    .finally(() => {
      if (pendingEditStartByThread.get(threadId) === editStartPromise) {
        pendingEditStartByThread.delete(threadId);
      }
    });
  pendingEditStartByThread.set(threadId, editStartPromise);
  return true;
}

// Commits or cancels the active queued-follow-up edit slot against Runtime IPC and restores the real draft.
export async function finishQueuedFollowupEditInComposer(params: {
  threadId: string;
  mode: "save" | "cancel";
  editorHandle?: ComposerEditorHandle | null;
  attachmentsNotReadyMessage?: string;
}): Promise<boolean> {
  const { threadId, mode, editorHandle, attachmentsNotReadyMessage } = params;
  const existingSession =
    useFollowupQueueStore.getState().editingByThread[threadId] ?? null;
  if (!existingSession) return false;
  if (inFlightFollowupOps.has(threadId)) return false;

  inFlightFollowupOps.add(threadId);
  try {
    if (mode === "cancel") {
      teardownEditSlot({ threadId, editorHandle, cancelNewAttachments: true });
      await releaseFollowupEditLock(threadId);
      return true;
    }

    const drafts = useDraftStore.getState();
    const editScope = followupEditAttachmentScope(threadId);
    const editQuoteScope = followupEditQuoteScope(threadId);
    const editAttachments =
      useComposerAttachmentStore.getState().scopes[editScope] ?? [];
    const editQuotes =
      useSelectionQuoteStore.getState().quotesByScope[editQuoteScope] ?? [];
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
    const skills = snapshot.skills ?? [];
    const richDraft = buildComposerRichDraftFallback(
      snapshot.richDraft,
      snapshot.references,
      skills,
    );
    const isEmpty = isSubmissionPayloadEmpty({
      text: snapshot.prompt,
      references: snapshot.references,
      skills,
      attachments: editAttachments,
      quotes: editQuotes,
    });

    try {
      await awaitPendingEditStart(threadId);
      const nextState = isEmpty
        ? await removeThreadFollowup({
            threadId,
            itemId: existingSession.editingItemId,
          })
        : await updateThreadFollowup({
            threadId,
            itemId: existingSession.editingItemId,
            input: {
              prompt: serializePromptWithQuotes(snapshot.prompt, editQuotes),
              richPromptJson: richDraft?.editorStateJson || null,
              references: snapshot.references,
              skills,
              attachments: toTurnAttachmentMetas(editAttachments),
            },
          });
      syncQueueState(threadId, nextState);
      teardownEditSlot({
        threadId,
        editorHandle,
        cancelNewAttachments: isEmpty,
      });
      if (isEmpty) {
        await releaseFollowupEditLock(threadId);
      }
      return true;
    } catch (error) {
      if (hasCommandFailureCode(error, "followup_not_found")) {
        teardownEditSlot({
          threadId,
          editorHandle,
          cancelNewAttachments: true,
        });
        await releaseFollowupEditLock(threadId);
        appToast.errorFromUnknown(error, "errors.sendTurnFailed");
        return false;
      }
      drafts.setThreadSendError(threadId, extractErrorMessage(error));
      return false;
    }
  } finally {
    inFlightFollowupOps.delete(threadId);
  }
}

// Validates and enqueues a composer snapshot via Runtime IPC (or saves the active inline edit).
export async function enqueueComposerFollowup(params: {
  threadId: string;
  editorHandle: ComposerEditorHandle | null | undefined;
  hasPendingProviderSwitch: boolean;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  messages: FollowupEnqueueMessages;
  sendNow?: boolean;
}): Promise<string | null> {
  const {
    threadId,
    editorHandle,
    hasPendingProviderSwitch,
    onCompact,
    messages,
    sendNow = false,
  } = params;
  const existingEdit =
    useFollowupQueueStore.getState().editingByThread[threadId];
  if (existingEdit) {
    const saved = await finishQueuedFollowupEditInComposer({
      threadId,
      mode: "save",
      editorHandle,
      attachmentsNotReadyMessage: messages.attachmentsBlocked,
    });
    return saved ? existingEdit.editingItemId : null;
  }
  if (inFlightFollowupOps.has(threadId)) {
    return null;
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

  const skills = snapshot.skills ?? [];
  if (
    isSubmissionPayloadEmpty({
      text: snapshot.prompt,
      references: snapshot.references,
      skills,
      attachments: scopeAttachments,
      quotes: scopeQuotes,
    })
  ) {
    return null;
  }

  const richDraft = buildComposerRichDraftFallback(
    snapshot.richDraft,
    snapshot.references,
    skills,
  );
  inFlightFollowupOps.add(threadId);
  try {
    const previousIds = new Set(
      getQueuedFollowups(threadId).map((item) => item.id),
    );
    const nextState = await enqueueThreadFollowup({
      threadId,
      input: {
        prompt: serializePromptWithQuotes(snapshot.prompt, scopeQuotes),
        richPromptJson: richDraft?.editorStateJson || null,
        references: snapshot.references,
        skills,
        attachments: toTurnAttachmentMetas(scopeAttachments),
        sendNow,
      },
    });
    syncQueueState(threadId, nextState);
    drafts.setThreadDraft(threadId, "", null);
    drafts.setThreadSendError(threadId, null);
    editorHandle?.clear();
    if (scopeAttachments.length > 0) {
      useComposerAttachmentStore.getState().replaceScopeItems(threadId, []);
    }
    if (scopeQuotes.length > 0) {
      useSelectionQuoteStore.getState().clearQuotes(threadId);
    }
    const added = nextState.items.find((item) => !previousIds.has(item.id));
    return (
      added?.id ??
      nextState.pendingImmediateItemId ??
      nextState.items[nextState.items.length - 1]?.id ??
      null
    );
  } catch (error) {
    if (hasCommandFailureCode(error, "followup_queue_full")) {
      appToast.info(messages.queueFull);
    } else {
      drafts.setThreadSendError(threadId, extractErrorMessage(error));
    }
    return null;
  } finally {
    inFlightFollowupOps.delete(threadId);
  }
}

// Immediately promotes a queued follow-up item when idle/paused or interrupts the active turn to promote it next.
export async function sendQueuedFollowupNow(
  params: FollowupDispatchContext & { itemId: string },
): Promise<void> {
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
  } = params;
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
  if (inFlightFollowupOps.has(threadId)) {
    return;
  }
  if (
    useFollowupQueueStore.getState().editingByThread[threadId]
      ?.editingItemId === itemId
  ) {
    const saved = await finishQueuedFollowupEditInComposer({
      threadId,
      mode: "save",
      editorHandle: getEditorHandle?.() ?? editorHandle,
      attachmentsNotReadyMessage,
    });
    if (!saved) return;
    if (!getQueuedFollowups(threadId).some((item) => item.id === itemId)) {
      return;
    }
  }
  if (inFlightFollowupOps.has(threadId)) {
    return;
  }
  inFlightFollowupOps.add(threadId);
  try {
    await awaitPendingEditStart(threadId);
    const nextState = await promoteThreadFollowup({ threadId, itemId });
    syncQueueState(threadId, nextState);
    if (useFollowupQueueStore.getState().editingByThread[threadId]) {
      teardownEditSlot({
        threadId,
        editorHandle: getEditorHandle?.() ?? editorHandle,
        cancelNewAttachments: true,
      });
    }
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.sendTurnFailed");
  } finally {
    inFlightFollowupOps.delete(threadId);
  }
}

// Injects mid-turn steer guidance directly into the active turn without interrupting it,
// routing non-steerable leading slash commands or skill invocations to the follow-up queue.
export async function steerActiveTurnFromComposer(
  params: FollowupDispatchContext & {
    onCompact?: (
      customInstructions?: string | null,
      options?: { fromSlash?: boolean },
    ) => Promise<boolean> | boolean;
    messages: FollowupEnqueueMessages;
  },
): Promise<boolean> {
  const {
    threadId,
    activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasPendingProviderSwitch,
    onCompact,
    messages,
  } = params;
  const editorHandle = params.getEditorHandle?.() ?? params.editorHandle;
  if (
    !activeTurnRunning ||
    isArchived ||
    exitSettling ||
    hasPendingRequests ||
    hasPendingProviderSwitch ||
    inFlightFollowupOps.has(threadId)
  ) {
    return false;
  }
  const drafts = useDraftStore.getState();
  const snapshot = readComposerSubmissionSnapshot({
    editorHandle,
    fallbackText: drafts.threadDrafts[threadId] ?? "",
    fallbackRichDraft: drafts.threadRichDrafts[threadId] ?? null,
  });
  if (
    isLeadingSlashCommandPrompt(snapshot.prompt) ||
    (snapshot.skills?.length ?? 0) > 0
  ) {
    const enqueuedId = await enqueueComposerFollowup({
      threadId,
      editorHandle,
      hasPendingProviderSwitch,
      onCompact,
      messages,
    });
    return enqueuedId !== null;
  }
  const scopeAttachments =
    useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  const scopeQuotes =
    useSelectionQuoteStore.getState().quotesByScope[threadId] ?? [];
  const attachmentGuard = evaluateAttachmentSubmissionGuard(scopeAttachments);
  if (!attachmentGuard.canSubmit) {
    drafts.setThreadSendError(threadId, messages.attachmentsBlocked);
    return false;
  }
  if (
    isSubmissionPayloadEmpty({
      text: snapshot.prompt,
      references: snapshot.references,
      skills: [],
      attachments: scopeAttachments,
      quotes: scopeQuotes,
    })
  ) {
    return false;
  }
  inFlightFollowupOps.add(threadId);
  try {
    await steerTurn({
      threadId,
      input: {
        prompt: serializePromptWithQuotes(snapshot.prompt, scopeQuotes),
        attachments: toTurnAttachmentMetas(scopeAttachments),
        references: snapshot.references,
      },
    });
    drafts.setThreadDraft(threadId, "", null);
    drafts.setThreadSendError(threadId, null);
    editorHandle?.clear();
    if (scopeAttachments.length > 0) {
      useComposerAttachmentStore.getState().replaceScopeItems(threadId, []);
    }
    if (scopeQuotes.length > 0) {
      useSelectionQuoteStore.getState().clearQuotes(threadId);
    }
    return true;
  } catch (error) {
    drafts.setThreadSendError(threadId, extractErrorMessage(error));
    return false;
  } finally {
    inFlightFollowupOps.delete(threadId);
  }
}

// Atomically enqueues the active composer draft and promotes it ahead of remaining queued items.
export async function sendComposerFollowupNow(
  params: FollowupDispatchContext & {
    onCompact?: (
      customInstructions?: string | null,
      options?: { fromSlash?: boolean },
    ) => Promise<boolean> | boolean;
    messages: FollowupEnqueueMessages;
  },
): Promise<void> {
  if (
    params.isArchived ||
    params.exitSettling ||
    params.hasPendingRequests ||
    params.hasPendingProviderSwitch
  ) {
    return;
  }
  if (params.activeTurnRunning && !(params.canInterrupt ?? true)) {
    return;
  }
  const existingEdit =
    useFollowupQueueStore.getState().editingByThread[params.threadId];
  if (existingEdit) {
    await sendQueuedFollowupNow({
      ...params,
      itemId: existingEdit.editingItemId,
    });
    return;
  }
  await enqueueComposerFollowup({
    threadId: params.threadId,
    editorHandle: params.getEditorHandle?.() ?? params.editorHandle,
    hasPendingProviderSwitch: params.hasPendingProviderSwitch,
    onCompact: params.onCompact,
    messages: params.messages,
    sendNow: true,
  });
}

// Clears paused queue state via Runtime IPC and promotes the head queued item when idle.
export async function resumePausedFollowupQueue(
  params: Pick<
    FollowupDispatchContext,
    "threadId" | "editorHandle" | "getEditorHandle"
  >,
): Promise<void> {
  if (inFlightFollowupOps.has(params.threadId)) return;
  inFlightFollowupOps.add(params.threadId);
  try {
    await awaitPendingEditStart(params.threadId);
    const nextState = await resumeThreadFollowups(params.threadId);
    syncQueueState(params.threadId, nextState);
    if (useFollowupQueueStore.getState().editingByThread[params.threadId]) {
      teardownEditSlot({
        threadId: params.threadId,
        editorHandle: params.getEditorHandle?.() ?? params.editorHandle,
        cancelNewAttachments: true,
      });
    }
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.sendTurnFailed");
  } finally {
    inFlightFollowupOps.delete(params.threadId);
  }
}

// Removes a queued follow-up item via Runtime IPC and tears down any active inline edit for that item.
export async function removeQueuedFollowupFromComposer(params: {
  threadId: string;
  itemId: string;
  editorHandle?: ComposerEditorHandle | null;
}): Promise<void> {
  const { threadId, itemId, editorHandle } = params;
  if (inFlightFollowupOps.has(threadId)) return;
  inFlightFollowupOps.add(threadId);
  const wasEditingItem =
    useFollowupQueueStore.getState().editingByThread[threadId]
      ?.editingItemId === itemId;
  try {
    if (wasEditingItem) {
      await awaitPendingEditStart(threadId);
    }
    const nextState = await removeThreadFollowup({ threadId, itemId });
    syncQueueState(threadId, nextState);
    if (wasEditingItem) {
      teardownEditSlot({ threadId, editorHandle, cancelNewAttachments: true });
      await releaseFollowupEditLock(threadId);
    }
  } catch (error) {
    if (wasEditingItem && hasCommandFailureCode(error, "followup_not_found")) {
      teardownEditSlot({ threadId, editorHandle, cancelNewAttachments: true });
      await releaseFollowupEditLock(threadId);
    }
    appToast.errorFromUnknown(error, "errors.sendTurnFailed");
  } finally {
    inFlightFollowupOps.delete(threadId);
  }
}

// Swaps a queued follow-up item with its adjacent neighbor via Runtime IPC.
export async function reorderQueuedFollowupInComposer(params: {
  threadId: string;
  itemId: string;
  direction: FollowupReorderDirection;
}): Promise<void> {
  try {
    const nextState = await reorderThreadFollowup({
      threadId: params.threadId,
      itemId: params.itemId,
      direction: params.direction,
    });
    syncQueueState(params.threadId, nextState);
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.sendTurnFailed");
  }
}
