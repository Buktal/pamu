/**
 * Bounded per-thread follow-up queue store, isolated edit-slot state, prompt history recall stepper,
 * and assistant turn Markdown extraction helpers for thread daily-driver workflows.
 */

import type {
  Turn,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { create } from "zustand";
import type { ComposerAttachmentItem } from "@/features/threads/composer-attachments/attachmentModel";
import type { ComposerRichDraftPayload } from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import { projectAssistantCodeComments } from "@/lib/code-comments";
import { upsertLruRecord } from "@/lib/utils";
import type { DirectPromptSendExtras } from "./submissionRecovery";

/** Maximum queued follow-up messages buffered per thread while a turn is streaming. */
export const MAX_QUEUED_FOLLOWUPS = 16;

/** Maximum distinct threads retaining non-empty follow-up queues simultaneously in memory. */
export const MAX_QUEUED_THREADS = 64;

// Returns the isolated attachment scope key backing queued follow-up editing for one thread.
export function followupEditAttachmentScope(threadId: string): string {
  return `__followup-edit__:${threadId}`;
}

export interface QueuedFollowupItem {
  id: string;
  text: string;
  references?: WorkspaceReference[];
  richDraft?: ComposerRichDraftPayload | null;
  attachments?: ComposerAttachmentItem[];
}

export interface QueuedFollowupEditSession {
  editingItemId: string;
  draftText: string;
  draftRichDraft: ComposerRichDraftPayload | null;
  originalAttachments: ComposerAttachmentItem[];
  invalidValidations?: WorkspaceReferenceValidation[];
}

export interface QueuedFollowupPayload {
  text: string;
  references?: readonly WorkspaceReference[];
  richDraft?: ComposerRichDraftPayload | null;
  attachments?: readonly ComposerAttachmentItem[];
}

export interface ThreadFollowupQueueControls {
  items: readonly QueuedFollowupItem[];
  editingSession: QueuedFollowupEditSession | null;
  hasUnsentDraft: boolean;
  onEnqueue: () => void;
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

// Enqueues one trimmed follow-up message with optional references, rich state, and attachments up to `MAX_QUEUED_FOLLOWUPS`.
export function enqueueFollowup(
  queue: readonly QueuedFollowupItem[],
  rawText: string,
  maxItems: number = MAX_QUEUED_FOLLOWUPS,
  references: readonly WorkspaceReference[] = [],
  extras?: DirectPromptSendExtras,
): { queue: QueuedFollowupItem[]; added: boolean; reason?: "empty" | "full" } {
  const text = rawText.trim();
  const attachments = extras?.attachments ?? [];
  if (!text && references.length === 0 && attachments.length === 0) {
    return { queue: [...queue], added: false, reason: "empty" };
  }
  if (queue.length >= maxItems) {
    return { queue: [...queue], added: false, reason: "full" };
  }
  const item: QueuedFollowupItem = {
    id: `followup-${nextQueueItemSeq++}`,
    text,
    ...(references.length > 0 ? { references: [...references] } : {}),
    ...(extras?.richDraft ? { richDraft: extras.richDraft } : {}),
    ...(attachments.length > 0
      ? { attachments: attachments.map((att) => ({ ...att })) }
      : {}),
  };
  return { queue: [...queue, item], added: true };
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

// Updates a queued item in place (or removes it when its edited text, references, and attachments are all empty).
export function updateQueuedFollowup(
  queue: readonly QueuedFollowupItem[],
  id: string,
  patch: QueuedFollowupPayload,
): QueuedFollowupItem[] {
  const text = patch.text.trim();
  const references = patch.references ?? [];
  const attachments = patch.attachments ?? [];
  if (!text && references.length === 0 && attachments.length === 0) {
    return removeQueuedFollowup(queue, id);
  }
  return queue.map((item) => {
    if (item.id !== id) return item;
    return {
      id: item.id,
      text,
      ...(references.length > 0 ? { references: [...references] } : {}),
      ...(patch.richDraft ? { richDraft: patch.richDraft } : {}),
      ...(attachments.length > 0
        ? { attachments: attachments.map((att) => ({ ...att })) }
        : {}),
    };
  });
}

interface FollowupQueueState {
  queuesByThread: Record<string, QueuedFollowupItem[]>;
  editingByThread: Record<string, QueuedFollowupEditSession>;
  pausedOnInvalidRefByThread: Record<string, string>;
  wasBusyByThread: Record<string, boolean>;
  dispatchingThreads: Record<string, boolean>;
  enqueue: (
    threadId: string,
    rawText: string,
    references?: readonly WorkspaceReference[],
    extras?: DirectPromptSendExtras,
  ) => { added: boolean; reason?: "empty" | "full" };
  dequeue: (threadId: string) => QueuedFollowupItem | null;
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

// Builds queue mutation actions (enqueue, dequeue, requeue, reorder, update, remove) for the follow-up store.
function createFollowupQueueItemActions(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
): Pick<
  FollowupQueueState,
  "enqueue" | "dequeue" | "requeueFront" | "reorder" | "updateItem" | "remove"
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
      return { added: result.added, reason: result.reason };
    },
    dequeue(threadId) {
      const current = get().queuesByThread[threadId];
      if (!current || current.length === 0) return null;
      const { next, queue } = dequeueFollowup(current);
      set((state) => ({
        queuesByThread: setThreadFollowupQueue(
          state.queuesByThread,
          threadId,
          queue,
        ),
      }));
      return next;
    },
    requeueFront(threadId, item) {
      set((state) => {
        const current = state.queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE;
        if (current.some((existing) => existing.id === item.id)) return state;
        return {
          queuesByThread: setThreadFollowupQueue(
            state.queuesByThread,
            threadId,
            [item, ...current].slice(0, MAX_QUEUED_FOLLOWUPS),
          ),
        };
      });
    },
    reorder(threadId, id, direction) {
      set((state) => {
        const current = state.queuesByThread[threadId];
        if (!current || current.length < 2) return state;
        return {
          queuesByThread: setThreadFollowupQueue(
            state.queuesByThread,
            threadId,
            reorderQueuedFollowup(current, id, direction),
          ),
        };
      });
    },
    updateItem(threadId, id, patch) {
      set((state) => {
        const current = state.queuesByThread[threadId];
        if (!current) return state;
        return {
          queuesByThread: setThreadFollowupQueue(
            state.queuesByThread,
            threadId,
            updateQueuedFollowup(current, id, patch),
          ),
        };
      });
    },
    remove(threadId, id) {
      const current = get().queuesByThread[threadId];
      const removedItem = current?.find((item) => item.id === id) ?? null;
      const existingEdit = get().editingByThread[threadId] ?? null;
      const clearedEdit =
        existingEdit?.editingItemId === id ? existingEdit : null;
      if (!removedItem && !clearedEdit) {
        return { removedItem: null, clearedEdit: null };
      }
      set((state) => {
        const queue = state.queuesByThread[threadId];
        return {
          queuesByThread: queue
            ? setThreadFollowupQueue(
                state.queuesByThread,
                threadId,
                removeQueuedFollowup(queue, id),
              )
            : state.queuesByThread,
          editingByThread: clearedEdit
            ? setBoundedThreadEntry(state.editingByThread, threadId, undefined)
            : state.editingByThread,
        };
      });
      return { removedItem, clearedEdit };
    },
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
    updateEditingDraft(threadId, text, richDraft) {
      const existing = get().editingByThread[threadId];
      if (!existing) return;
      set((state) => ({
        editingByThread: setBoundedThreadEntry(
          state.editingByThread,
          threadId,
          {
            ...existing,
            draftText: text,
            draftRichDraft: richDraft,
          },
        ),
      }));
    },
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

// Builds pause, busy-transition, and single-flight dispatch-lock actions for the follow-up store.
function createFollowupDispatchActions(
  set: FollowupStoreSet,
  get: FollowupStoreGet,
): Pick<
  FollowupQueueState,
  "markInvalidRefPause" | "setThreadBusy" | "beginDispatch" | "endDispatch"
> {
  return {
    markInvalidRefPause(threadId, itemId) {
      set((state) => {
        if (
          (itemId ?? undefined) === state.pausedOnInvalidRefByThread[threadId]
        )
          return state;
        return {
          pausedOnInvalidRefByThread: setBoundedThreadEntry(
            state.pausedOnInvalidRefByThread,
            threadId,
            itemId ?? undefined,
          ),
        };
      });
    },
    setThreadBusy(threadId, busy) {
      set((state) => {
        if (Boolean(state.wasBusyByThread[threadId]) === busy) return state;
        return {
          wasBusyByThread: setBoundedThreadEntry(
            state.wasBusyByThread,
            threadId,
            busy ? true : undefined,
          ),
        };
      });
    },
    beginDispatch(threadId) {
      if (get().dispatchingThreads[threadId]) return false;
      set((state) => ({
        dispatchingThreads: setBoundedThreadEntry(
          state.dispatchingThreads,
          threadId,
          true,
        ),
      }));
      return true;
    },
    endDispatch(threadId) {
      set((state) => {
        if (!state.dispatchingThreads[threadId]) return state;
        return {
          dispatchingThreads: setBoundedThreadEntry(
            state.dispatchingThreads,
            threadId,
            undefined,
          ),
        };
      });
    },
  };
}

// Collects deduplicated staged attachment IDs held by one thread's queued follow-ups and active edit session.
function collectThreadFollowupStagedIds(
  queue: readonly QueuedFollowupItem[] | undefined,
  editSession: QueuedFollowupEditSession | undefined,
): string[] {
  const stagedIds = new Set<string>();
  for (const item of queue ?? []) {
    for (const att of item.attachments ?? []) {
      if (att.stagedId) stagedIds.add(att.stagedId);
    }
  }
  for (const att of editSession?.originalAttachments ?? []) {
    if (att.stagedId) stagedIds.add(att.stagedId);
  }
  return [...stagedIds];
}

/** Persistent in-memory Zustand store retaining bounded per-thread follow-up queues, edit slots, and busy state. */
export const useFollowupQueueStore = create<FollowupQueueState>((set, get) => ({
  queuesByThread: {},
  editingByThread: {},
  pausedOnInvalidRefByThread: {},
  wasBusyByThread: {},
  dispatchingThreads: {},
  ...createFollowupQueueItemActions(set, get),
  ...createFollowupEditSessionActions(set, get),
  ...createFollowupDispatchActions(set, get),
  // Purges one thread's queued follow-ups, edit slot, and dispatch flags, returning orphaned staged attachment IDs.
  clearThread(threadId) {
    const state = get();
    const stagedIds = collectThreadFollowupStagedIds(
      state.queuesByThread[threadId],
      state.editingByThread[threadId],
    );
    set((current) => ({
      queuesByThread: setBoundedThreadEntry(
        current.queuesByThread,
        threadId,
        undefined,
      ),
      editingByThread: setBoundedThreadEntry(
        current.editingByThread,
        threadId,
        undefined,
      ),
      pausedOnInvalidRefByThread: setBoundedThreadEntry(
        current.pausedOnInvalidRefByThread,
        threadId,
        undefined,
      ),
      wasBusyByThread: setBoundedThreadEntry(
        current.wasBusyByThread,
        threadId,
        undefined,
      ),
      dispatchingThreads: setBoundedThreadEntry(
        current.dispatchingThreads,
        threadId,
        undefined,
      ),
    }));
    return stagedIds;
  },
  reset() {
    set({
      queuesByThread: {},
      editingByThread: {},
      pausedOnInvalidRefByThread: {},
      wasBusyByThread: {},
      dispatchingThreads: {},
    });
  },
}));

// Steps through chronological user prompt history on ArrowUp / ArrowDown in an empty composer.
export function stepPromptHistory(
  history: readonly string[],
  cursor: number | null,
  direction: "up" | "down",
): { cursor: number | null; text: string } {
  if (history.length === 0) {
    return { cursor: null, text: "" };
  }
  if (direction === "up") {
    const nextCursor =
      cursor === null ? history.length - 1 : Math.max(0, cursor - 1);
    return { cursor: nextCursor, text: history[nextCursor] ?? "" };
  }
  if (cursor === null) {
    return { cursor: null, text: "" };
  }
  const nextCursor = cursor + 1;
  if (nextCursor >= history.length) {
    return { cursor: null, text: "" };
  }
  return { cursor: nextCursor, text: history[nextCursor] ?? "" };
}

// Extracts deduplicated chronological user prompts from loaded standard turns for ↑/↓ history recall.
export function buildThreadPromptHistory(turns: readonly Turn[]): string[] {
  const result: string[] = [];
  for (const turn of turns) {
    if (turn.kind === "compaction") continue;
    const trimmed = turn.prompt.trim();
    if (!trimmed) continue;
    if (result[result.length - 1] !== trimmed) {
      result.push(trimmed);
    }
  }
  return result;
}

// Joins visible assistant Markdown text segments from a single turn for one-click Copy Markdown.
export function extractAssistantTurnMarkdown(turn: Turn): string {
  const chunks: string[] = [];
  for (const item of turn.items) {
    if (item.kind === "assistant_text") {
      const visible = projectAssistantCodeComments(item.text, {
        streaming: false,
      }).visibleText.trim();
      if (visible.length > 0) {
        chunks.push(visible);
      }
    }
  }
  if (chunks.length > 0) {
    return chunks.join("\n\n");
  }
  return turn.response
    ? projectAssistantCodeComments(turn.response, {
        streaming: false,
      }).visibleText.trim()
    : "";
}
