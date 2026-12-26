/**
 * Bounded per-thread follow-up queue store and isolated edit-slot state for thread daily-driver workflows.
 */

import type {
  SkillReference,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { create } from "zustand";
import type { ComposerAttachmentItem } from "@/features/threads/composer-attachments/attachmentModel";
import type { ComposerRichDraftPayload } from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import { upsertLruRecord } from "@/lib/utils";
import { followupEditQuoteScope } from "@/state";
import {
  type DirectPromptSendExtras,
  isSubmissionPayloadEmpty,
} from "./submissionRecovery";

export { followupEditQuoteScope };

/** Maximum queued follow-up messages buffered per thread while a turn is streaming. */
export const MAX_QUEUED_FOLLOWUPS = 16;

/** Maximum distinct threads retaining non-empty follow-up queues simultaneously in memory. */
export const MAX_QUEUED_THREADS = 64;

// Returns the isolated attachment scope key backing queued follow-up editing for one thread.
export function followupEditAttachmentScope(threadId: string): string {
  return `__followup-edit__:${threadId}`;
}

export type FollowupQueuePauseReason = "stopped" | "failed";

export interface QueuedFollowupItem {
  id: string;
  text: string;
  references?: WorkspaceReference[];
  skills?: SkillReference[];
  richDraft?: ComposerRichDraftPayload | null;
  attachments?: ComposerAttachmentItem[];
  quotes?: SelectionQuoteItem[];
}

export interface QueuedFollowupEditSession {
  editingItemId: string;
  draftText: string;
  draftRichDraft: ComposerRichDraftPayload | null;
  originalAttachments: ComposerAttachmentItem[];
  originalQuotes: SelectionQuoteItem[];
  invalidValidations?: WorkspaceReferenceValidation[];
}

export interface QueuedFollowupPayload {
  text: string;
  references?: readonly WorkspaceReference[];
  skills?: readonly SkillReference[];
  richDraft?: ComposerRichDraftPayload | null;
  attachments?: readonly ComposerAttachmentItem[];
  quotes?: readonly SelectionQuoteItem[];
}

export interface ThreadFollowupQueueControls {
  items: readonly QueuedFollowupItem[];
  editingSession: QueuedFollowupEditSession | null;
  hasUnsentDraft: boolean;
  pauseReason?: FollowupQueuePauseReason | null;
  pendingImmediateItemId?: string | null;
  canSendNow?: boolean;
  onEnqueue: () => void;
  onSendNow?: (id: string) => void;
  onSendNowFromComposer?: () => void;
  onResumeQueue?: () => void;
  onEdit: (id: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onReorder: (id: string, direction: "up" | "down") => void;
  onRemove: (id: string) => void;
}

export const EMPTY_FOLLOWUP_QUEUE: QueuedFollowupItem[] = [];

// Updates one thread-keyed record while pruning cleared (`undefined`) entries and enforcing LRU bounds.
function setBoundedThreadEntry<T>(
  current: Readonly<Record<string, T>>,
  threadId: string,
  value: NoInfer<T> | undefined,
  maxThreads: number = MAX_QUEUED_THREADS,
): Record<string, T> {
  if (value === undefined) {
    if (!(threadId in current)) return { ...current };
    const next: Record<string, T> = { ...current };
    delete next[threadId];
    return next;
  }
  return upsertLruRecord(
    current,
    Object.keys(current),
    threadId,
    value,
    threadId,
    maxThreads,
  ).record;
}

// Updates one thread's follow-up queue, pruning empty entries and enforcing `MAX_QUEUED_THREADS` FIFO eviction.
export function setThreadFollowupQueue(
  current: Readonly<Record<string, QueuedFollowupItem[]>>,
  threadId: string,
  nextQueue: QueuedFollowupItem[],
  maxThreads: number = MAX_QUEUED_THREADS,
): Record<string, QueuedFollowupItem[]> {
  return setBoundedThreadEntry(
    current,
    threadId,
    nextQueue.length > 0 ? nextQueue : undefined,
    maxThreads,
  );
}

let nextQueueItemSeq = 1;

// Builds one normalized queued follow-up item omitting empty optional slices.
function buildQueuedFollowupItem(
  id: string,
  text: string,
  references: readonly WorkspaceReference[],
  skills: readonly SkillReference[],
  richDraft: ComposerRichDraftPayload | null | undefined,
  attachments: readonly ComposerAttachmentItem[],
  quotes: readonly SelectionQuoteItem[],
): QueuedFollowupItem {
  return {
    id,
    text,
    ...(references.length > 0 ? { references: [...references] } : {}),
    ...(skills.length > 0 ? { skills: [...skills] } : {}),
    ...(richDraft ? { richDraft } : {}),
    ...(attachments.length > 0
      ? { attachments: attachments.map((att) => ({ ...att })) }
      : {}),
    ...(quotes.length > 0
      ? { quotes: quotes.map((quote) => ({ ...quote })) }
      : {}),
  };
}

// Enqueues one trimmed follow-up message with optional references, rich state, attachments, and quotes up to `MAX_QUEUED_FOLLOWUPS`.
export function enqueueFollowup(
  queue: readonly QueuedFollowupItem[],
  rawText: string,
  maxItems: number = MAX_QUEUED_FOLLOWUPS,
  references: readonly WorkspaceReference[] = [],
  extras?: DirectPromptSendExtras,
): {
  queue: QueuedFollowupItem[];
  added: boolean;
  itemId?: string;
  reason?: "empty" | "full";
} {
  const text = rawText.trim();
  const skills = extras?.richDraft?.skills ?? [];
  const attachments = extras?.attachments ?? [];
  const quotes = extras?.quotes ?? [];
  if (
    isSubmissionPayloadEmpty({ text, references, skills, attachments, quotes })
  ) {
    return { queue: [...queue], added: false, reason: "empty" };
  }
  if (queue.length >= maxItems) {
    return { queue: [...queue], added: false, reason: "full" };
  }
  const id = `followup-${nextQueueItemSeq++}`;
  const item = buildQueuedFollowupItem(
    id,
    text,
    references,
    skills,
    extras?.richDraft,
    attachments,
    quotes,
  );
  return { queue: [...queue, item], added: true, itemId: id };
}

// Removes and returns the oldest queued follow-up message in FIFO order.
export function dequeueFollowup(queue: readonly QueuedFollowupItem[]): {
  next: QueuedFollowupItem | null;
  queue: QueuedFollowupItem[];
} {
  if (queue.length === 0) {
    return { next: null, queue: [] };
  }
  return { next: queue[0], queue: queue.slice(1) };
}

// Removes a single queued follow-up item by identifier.
export function removeQueuedFollowup(
  queue: readonly QueuedFollowupItem[],
  id: string,
): QueuedFollowupItem[] {
  return queue.filter((item) => item.id !== id);
}

// Moves a single queued follow-up item one slot up or down while preserving all other order.
export function reorderQueuedFollowup(
  queue: readonly QueuedFollowupItem[],
  id: string,
  direction: "up" | "down",
): QueuedFollowupItem[] {
  const index = queue.findIndex((item) => item.id === id);
  if (index === -1) return [...queue];
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= queue.length) {
    return [...queue];
  }
  const next = [...queue];
  const current = next[index];
  const neighbor = next[targetIndex];
  if (!current || !neighbor) return next;
  next[index] = neighbor;
  next[targetIndex] = current;
  return next;
}

// Updates a queued item in place (or removes it when its edited text, references, attachments, and quotes are all empty).
export function updateQueuedFollowup(
  queue: readonly QueuedFollowupItem[],
  id: string,
  patch: QueuedFollowupPayload,
): QueuedFollowupItem[] {
  const text = patch.text.trim();
  const references = patch.references ?? [];
  const skills = patch.skills ?? patch.richDraft?.skills ?? [];
  const attachments = patch.attachments ?? [];
  const quotes = patch.quotes ?? [];
  if (
    isSubmissionPayloadEmpty({ text, references, skills, attachments, quotes })
  ) {
    return removeQueuedFollowup(queue, id);
  }
  return queue.map((item) =>
    item.id !== id
      ? item
      : buildQueuedFollowupItem(
          item.id,
          text,
          references,
          skills,
          patch.richDraft,
          attachments,
          quotes,
        ),
  );
}

interface FollowupQueueState {
  queuesByThread: Record<string, QueuedFollowupItem[]>;
  editingByThread: Record<string, QueuedFollowupEditSession>;
  pausedOnInvalidRefByThread: Record<string, string>;
  pauseReasonByThread: Record<string, FollowupQueuePauseReason>;
  pendingImmediateItemIdByThread: Record<string, string>;
  pendingImmediateOverflowByThread: Record<string, QueuedFollowupItem>;
  wasBusyByThread: Record<string, boolean>;
  dispatchingThreads: Record<string, boolean>;
  enqueue: (
    threadId: string,
    rawText: string,
    references?: readonly WorkspaceReference[],
    extras?: DirectPromptSendExtras,
  ) => { added: boolean; itemId?: string; reason?: "empty" | "full" };
  stagePendingImmediateOverflow: (
    threadId: string,
    rawText: string,
    references?: readonly WorkspaceReference[],
    extras?: DirectPromptSendExtras,
  ) => { added: boolean; itemId?: string; reason?: "empty" | "full" };
  takePendingImmediateOverflow: (threadId: string) => QueuedFollowupItem | null;
  dequeue: (threadId: string) => QueuedFollowupItem | null;
  dequeueById: (threadId: string, itemId: string) => QueuedFollowupItem | null;
  requeueFront: (threadId: string, item: QueuedFollowupItem) => void;
  reorder: (threadId: string, id: string, direction: "up" | "down") => void;
  updateItem: (
    threadId: string,
    id: string,
    patch: QueuedFollowupPayload,
  ) => void;
  startEditing: (
    threadId: string,
    itemId: string,
    invalidValidations?: readonly WorkspaceReferenceValidation[],
  ) => QueuedFollowupItem | null;
  updateEditingDraft: (
    threadId: string,
    text: string,
    richDraft: ComposerRichDraftPayload | null,
  ) => void;
  finishEditing: (
    threadId: string,
    mode: "save" | "cancel",
    updated?: QueuedFollowupPayload,
  ) => QueuedFollowupEditSession | null;
  remove: (
    threadId: string,
    id: string,
  ) => {
    removedItem: QueuedFollowupItem | null;
    clearedEdit: QueuedFollowupEditSession | null;
  };
  markInvalidRefPause: (threadId: string, itemId: string | null) => void;
  setPauseReason: (
    threadId: string,
    reason: FollowupQueuePauseReason | null,
  ) => void;
  setPendingImmediateItem: (threadId: string, itemId: string | null) => void;
  setThreadBusy: (threadId: string, busy: boolean) => void;
  beginDispatch: (threadId: string) => boolean;
  endDispatch: (threadId: string) => void;
  clearThread: (threadId: string) => string[];
  reset: () => void;
}

type FollowupStoreSet = (
  partial:
    | Partial<FollowupQueueState>
    | ((state: FollowupQueueState) => Partial<FollowupQueueState>),
) => void;
type FollowupStoreGet = () => FollowupQueueState;

// Clears `pendingImmediateItemIdByThread[threadId]` only when it matches `itemId`.
function clearMatchingImmediateItem(
  current: Readonly<Record<string, string>>,
  threadId: string,
  itemId: string,
): Record<string, string> {
  return current[threadId] === itemId
    ? setBoundedThreadEntry(current, threadId, undefined)
    : { ...current };
}

// Clears `pendingImmediateOverflowByThread[threadId]` and matching immediate-send mark, returning the removed item.
function consumeOverflowSlot(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
  threadId: string,
  expectedId: string | null,
): QueuedFollowupItem | null {
  const item = get().pendingImmediateOverflowByThread[threadId] ?? null;
  if (!item || (expectedId !== null && item.id !== expectedId)) return null;
  set((state) => ({
    pendingImmediateOverflowByThread: setBoundedThreadEntry(
      state.pendingImmediateOverflowByThread,
      threadId,
      undefined,
    ),
    pendingImmediateItemIdByThread: clearMatchingImmediateItem(
      state.pendingImmediateItemIdByThread,
      threadId,
      item.id,
    ),
  }));
  return item;
}

// Dequeues either the FIFO head item or a targeted item ID, clearing matching immediate-send marks.
function dequeueMatchingFollowup(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
  threadId: string,
  targetId: string | null,
): QueuedFollowupItem | null {
  if (targetId !== null) {
    const overflow = consumeOverflowSlot(set, get, threadId, targetId);
    if (overflow) return overflow;
  }
  const current = get().queuesByThread[threadId];
  if (!current || current.length === 0) return null;
  if (targetId === null) {
    const { next, queue } = dequeueFollowup(current);
    set((state) => ({
      queuesByThread: setThreadFollowupQueue(
        state.queuesByThread,
        threadId,
        queue,
      ),
    }));
    return next;
  }
  const target = current.find((item) => item.id === targetId) ?? null;
  if (!target) return null;
  set((state) => ({
    queuesByThread: setThreadFollowupQueue(
      state.queuesByThread,
      threadId,
      removeQueuedFollowup(current, targetId),
    ),
    pendingImmediateItemIdByThread: clearMatchingImmediateItem(
      state.pendingImmediateItemIdByThread,
      threadId,
      targetId,
    ),
  }));
  return target;
}

// Stages one overflow item into `pendingImmediateOverflowByThread[threadId]` when the slot is free.
function stageOverflowFollowup(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
  threadId: string,
  rawText: string,
  references?: readonly WorkspaceReference[],
  extras?: DirectPromptSendExtras,
): { added: boolean; itemId?: string; reason?: "empty" | "full" } {
  if (get().pendingImmediateOverflowByThread[threadId]) {
    return { added: false, reason: "full" };
  }
  const result = enqueueFollowup([], rawText, 1, references, extras);
  const item = result.queue[0];
  if (!result.added || !item) return { added: false, reason: result.reason };
  set((state) => ({
    pendingImmediateOverflowByThread: setBoundedThreadEntry(
      state.pendingImmediateOverflowByThread,
      threadId,
      item,
    ),
  }));
  return { added: true, itemId: item.id };
}

// Removes one queued follow-up item and clears any matching edit session or immediate-send mark.
function removeFollowupItem(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
  threadId: string,
  id: string,
) {
  const removedItem =
    get().queuesByThread[threadId]?.find((item) => item.id === id) ?? null;
  const existingEdit = get().editingByThread[threadId] ?? null;
  const clearedEdit = existingEdit?.editingItemId === id ? existingEdit : null;
  if (!removedItem && !clearedEdit) {
    return { removedItem: null, clearedEdit: null };
  }
  set((state) => ({
    queuesByThread: state.queuesByThread[threadId]
      ? setThreadFollowupQueue(
          state.queuesByThread,
          threadId,
          removeQueuedFollowup(state.queuesByThread[threadId], id),
        )
      : state.queuesByThread,
    editingByThread: clearedEdit
      ? setBoundedThreadEntry(state.editingByThread, threadId, undefined)
      : state.editingByThread,
    pendingImmediateItemIdByThread: clearMatchingImmediateItem(
      state.pendingImmediateItemIdByThread,
      threadId,
      id,
    ),
  }));
  return { removedItem, clearedEdit };
}

// Replaces one thread's follow-up queue via `updater`, returning unchanged state when missing.
function patchThreadQueue(
  set: FollowupStoreSet,
  threadId: string,
  updater: (current: QueuedFollowupItem[]) => QueuedFollowupItem[] | null,
): void {
  set((state) => {
    const current = state.queuesByThread[threadId];
    const next = current ? updater(current) : null;
    return next
      ? {
          queuesByThread: setThreadFollowupQueue(
            state.queuesByThread,
            threadId,
            next,
          ),
        }
      : state;
  });
}

// Builds queue mutation actions (enqueue, dequeue, requeue, reorder, update, remove) for the follow-up store.
function createFollowupQueueItemActions(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
): Pick<
  FollowupQueueState,
  | "enqueue"
  | "stagePendingImmediateOverflow"
  | "takePendingImmediateOverflow"
  | "dequeue"
  | "dequeueById"
  | "requeueFront"
  | "reorder"
  | "updateItem"
  | "remove"
> {
  return {
    enqueue(threadId, rawText, references, extras) {
      const current = get().queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE;
      const result = enqueueFollowup(
        current,
        rawText,
        MAX_QUEUED_FOLLOWUPS,
        references,
        extras,
      );
      if (result.added) {
        set((state) => ({
          queuesByThread: setThreadFollowupQueue(
            state.queuesByThread,
            threadId,
            result.queue,
          ),
        }));
      }
      return {
        added: result.added,
        itemId: result.itemId,
        reason: result.reason,
      };
    },
    stagePendingImmediateOverflow: (threadId, rawText, references, extras) =>
      stageOverflowFollowup(set, get, threadId, rawText, references, extras),
    takePendingImmediateOverflow: (threadId) =>
      consumeOverflowSlot(set, get, threadId, null),
    dequeue: (threadId) => dequeueMatchingFollowup(set, get, threadId, null),
    dequeueById: (threadId, itemId) =>
      dequeueMatchingFollowup(set, get, threadId, itemId),
    requeueFront(threadId, item) {
      set((state) => {
        const current = state.queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE;
        if (current.some((existing) => existing.id === item.id)) return state;
        return current.length >= MAX_QUEUED_FOLLOWUPS
          ? {
              pendingImmediateOverflowByThread: setBoundedThreadEntry(
                state.pendingImmediateOverflowByThread,
                threadId,
                item,
              ),
            }
          : {
              queuesByThread: setThreadFollowupQueue(
                state.queuesByThread,
                threadId,
                [item, ...current],
              ),
            };
      });
    },
    reorder: (threadId, id, direction) =>
      patchThreadQueue(set, threadId, (current) =>
        current.length < 2
          ? null
          : reorderQueuedFollowup(current, id, direction),
      ),
    updateItem: (threadId, id, patch) =>
      patchThreadQueue(set, threadId, (current) =>
        updateQueuedFollowup(current, id, patch),
      ),
    remove: (threadId, id) => removeFollowupItem(set, get, threadId, id),
  };
}

// Builds isolated edit-session actions for the follow-up queue store.
function createFollowupEditSessionActions(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
): Pick<
  FollowupQueueState,
  "startEditing" | "updateEditingDraft" | "finishEditing"
> {
  return {
    startEditing(threadId, itemId, invalidValidations) {
      const target =
        get().queuesByThread[threadId]?.find((item) => item.id === itemId) ??
        null;
      if (!target) return null;
      const nextSession: QueuedFollowupEditSession = {
        editingItemId: itemId,
        draftText: target.text,
        draftRichDraft:
          target.richDraft ??
          (target.references && target.references.length > 0
            ? { editorStateJson: "", references: [...target.references] }
            : null),
        originalAttachments: (target.attachments ?? []).map((att) => ({
          ...att,
        })),
        originalQuotes: (target.quotes ?? []).map((quote) => ({ ...quote })),
        ...(invalidValidations && invalidValidations.length > 0
          ? { invalidValidations: [...invalidValidations] }
          : {}),
      };
      set((state) => ({
        editingByThread: setBoundedThreadEntry(
          state.editingByThread,
          threadId,
          nextSession,
        ),
      }));
      return target;
    },
    updateEditingDraft: (threadId, text, richDraft) =>
      set((state) => {
        const existing = state.editingByThread[threadId];
        return existing
          ? {
              editingByThread: setBoundedThreadEntry(
                state.editingByThread,
                threadId,
                { ...existing, draftText: text, draftRichDraft: richDraft },
              ),
            }
          : state;
      }),
    finishEditing(threadId, mode, updated) {
      const session = get().editingByThread[threadId] ?? null;
      if (!session) return null;
      set((state) => {
        const currentQueue = state.queuesByThread[threadId];
        const nextQueues =
          mode === "save" && updated && currentQueue
            ? setThreadFollowupQueue(
                state.queuesByThread,
                threadId,
                updateQueuedFollowup(
                  currentQueue,
                  session.editingItemId,
                  updated,
                ),
              )
            : state.queuesByThread;
        return {
          queuesByThread: nextQueues,
          editingByThread: setBoundedThreadEntry(
            state.editingByThread,
            threadId,
            undefined,
          ),
        };
      });
      return session;
    },
  };
}

// Updates one bounded thread-keyed field only when its value changes.
function updateBoundedFlag<K extends keyof FollowupQueueState, V>(
  set: FollowupStoreSet,
  key: K,
  threadId: string,
  nextValue: V | undefined,
): void {
  set((state) => {
    const current = state[key] as Readonly<Record<string, V>>;
    if (nextValue === current[threadId]) return state;
    return {
      [key]: setBoundedThreadEntry(current, threadId, nextValue),
    } as Partial<FollowupQueueState>;
  });
}

// Builds pause, busy-transition, and single-flight dispatch-lock actions for the follow-up store.
function createFollowupDispatchActions(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
): Pick<
  FollowupQueueState,
  | "markInvalidRefPause"
  | "setPauseReason"
  | "setPendingImmediateItem"
  | "setThreadBusy"
  | "beginDispatch"
  | "endDispatch"
> {
  return {
    markInvalidRefPause: (threadId, itemId) =>
      updateBoundedFlag(
        set,
        "pausedOnInvalidRefByThread",
        threadId,
        itemId ?? undefined,
      ),
    setPauseReason: (threadId, reason) =>
      updateBoundedFlag(
        set,
        "pauseReasonByThread",
        threadId,
        reason ?? undefined,
      ),
    setPendingImmediateItem: (threadId, itemId) =>
      updateBoundedFlag(
        set,
        "pendingImmediateItemIdByThread",
        threadId,
        itemId ?? undefined,
      ),
    setThreadBusy: (threadId, busy) =>
      updateBoundedFlag(
        set,
        "wasBusyByThread",
        threadId,
        busy ? true : undefined,
      ),
    beginDispatch(threadId) {
      if (get().dispatchingThreads[threadId]) return false;
      updateBoundedFlag(set, "dispatchingThreads", threadId, true);
      return true;
    },
    endDispatch: (threadId) =>
      updateBoundedFlag(set, "dispatchingThreads", threadId, undefined),
  };
}

const EMPTY_FOLLOWUP_STORE_DATA = {
  queuesByThread: {},
  editingByThread: {},
  pausedOnInvalidRefByThread: {},
  pauseReasonByThread: {},
  pendingImmediateItemIdByThread: {},
  pendingImmediateOverflowByThread: {},
  wasBusyByThread: {},
  dispatchingThreads: {},
};

// Collects deduplicated staged attachment IDs held by one thread's queued follow-ups and active edit session.
function collectThreadFollowupStagedIds(
  queue: readonly QueuedFollowupItem[] | undefined,
  editSession: QueuedFollowupEditSession | undefined,
  overflowItem?: QueuedFollowupItem,
): string[] {
  const all = [
    ...(queue ?? []).flatMap((item) => item.attachments ?? []),
    ...(overflowItem?.attachments ?? []),
    ...(editSession?.originalAttachments ?? []),
  ];
  return [
    ...new Set(all.map((att) => att.stagedId).filter((id) => Boolean(id))),
  ];
}

/** Persistent in-memory Zustand store retaining bounded per-thread follow-up queues, edit slots, and busy state. */
export const useFollowupQueueStore = create<FollowupQueueState>((set, get) => ({
  ...EMPTY_FOLLOWUP_STORE_DATA,
  ...createFollowupQueueItemActions(set, get),
  ...createFollowupEditSessionActions(set, get),
  ...createFollowupDispatchActions(set, get),
  // Purges one thread's queued follow-ups, edit slot, and dispatch flags, returning orphaned staged attachment IDs.
  clearThread(threadId) {
    const state = get();
    const stagedIds = collectThreadFollowupStagedIds(
      state.queuesByThread[threadId],
      state.editingByThread[threadId],
      state.pendingImmediateOverflowByThread[threadId],
    );
    const drop = <T>(map: Readonly<Record<string, T>>) =>
      setBoundedThreadEntry(map, threadId, undefined);
    set((current) => ({
      queuesByThread: drop(current.queuesByThread),
      editingByThread: drop(current.editingByThread),
      pausedOnInvalidRefByThread: drop(current.pausedOnInvalidRefByThread),
      pauseReasonByThread: drop(current.pauseReasonByThread),
      pendingImmediateItemIdByThread: drop(
        current.pendingImmediateItemIdByThread,
      ),
      pendingImmediateOverflowByThread: drop(
        current.pendingImmediateOverflowByThread,
      ),
      wasBusyByThread: drop(current.wasBusyByThread),
      dispatchingThreads: drop(current.dispatchingThreads),
    }));
    return stagedIds;
  },
  reset: () => set(EMPTY_FOLLOWUP_STORE_DATA),
}));
