/**
 * Bounded per-thread follow-up queue (Zustand store surviving view unmounts),
 * empty-composer prompt history recall stepper, and assistant turn Markdown extraction
 * helpers for thread daily-driver workflows.
 */

import type { ThreadSnapshot, Turn, WorkspaceReference } from "@pamu/contracts";
import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { threadProjectionStore } from "@/agent/projection";
import { appToast, snapshotHasActiveTurn, useDraftStore } from "@/state";
import type { ComposerEditorHandle } from "../composer-editor/ComposerEditor";
import { parseCompactSlashCommand } from "../composer-editor/slashCommandHelpers";
import { readComposerSubmissionSnapshot } from "./turnSubmission";

/** Maximum queued follow-up messages buffered per thread while a turn is streaming. */
export const MAX_QUEUED_FOLLOWUPS = 16;

/** Maximum distinct threads retaining non-empty follow-up queues simultaneously in memory. */
export const MAX_QUEUED_THREADS = 64;

export interface QueuedFollowupItem {
  id: string;
  text: string;
  references?: WorkspaceReference[];
}

const EMPTY_FOLLOWUP_QUEUE: QueuedFollowupItem[] = [];

// Updates one thread-keyed record while pruning cleared (`undefined`) entries and enforcing FIFO bounds.
function setBoundedThreadEntry<T>(
  current: Readonly<Record<string, T>>,
  threadId: string,
  value: NoInfer<T> | undefined,
  maxThreads: number = MAX_QUEUED_THREADS,
): Record<string, T> {
  const next: Record<string, T> = { ...current };
  delete next[threadId];
  if (value !== undefined) {
    next[threadId] = value;
  }
  const keys = Object.keys(next);
  while (keys.length > maxThreads) {
    const oldest = keys.shift();
    if (oldest !== undefined) {
      delete next[oldest];
    }
  }
  return next;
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

// Enqueues one trimmed follow-up message with optional file references up to `MAX_QUEUED_FOLLOWUPS`.
export function enqueueFollowup(
  queue: readonly QueuedFollowupItem[],
  rawText: string,
  maxItems: number = MAX_QUEUED_FOLLOWUPS,
  references: readonly WorkspaceReference[] = [],
): { queue: QueuedFollowupItem[]; added: boolean; reason?: "empty" | "full" } {
  const text = rawText.trim();
  if (!text) {
    return { queue: [...queue], added: false, reason: "empty" };
  }
  if (queue.length >= maxItems) {
    return { queue: [...queue], added: false, reason: "full" };
  }
  const item: QueuedFollowupItem = {
    id: `followup-${nextQueueItemSeq++}`,
    text,
    ...(references.length > 0 ? { references: [...references] } : {}),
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

interface FollowupQueueState {
  queuesByThread: Record<string, QueuedFollowupItem[]>;
  wasBusyByThread: Record<string, boolean>;
  dispatchingThreads: Record<string, boolean>;
  enqueue: (
    threadId: string,
    rawText: string,
    references?: readonly WorkspaceReference[],
  ) => { added: boolean; reason?: "empty" | "full" };
  dequeue: (threadId: string) => QueuedFollowupItem | null;
  requeueFront: (threadId: string, item: QueuedFollowupItem) => void;
  remove: (threadId: string, id: string) => void;
  setThreadBusy: (threadId: string, busy: boolean) => void;
  beginDispatch: (threadId: string) => boolean;
  endDispatch: (threadId: string) => void;
  reset: () => void;
}

/** Persistent in-memory Zustand store retaining bounded per-thread follow-up queues and busy state across route switches. */
export const useFollowupQueueStore = create<FollowupQueueState>((set, get) => ({
  queuesByThread: {},
  wasBusyByThread: {},
  dispatchingThreads: {},
  enqueue(threadId, rawText, references) {
    const current = get().queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE;
    const result = enqueueFollowup(
      current,
      rawText,
      MAX_QUEUED_FOLLOWUPS,
      references,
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
    if (!current || current.length === 0) {
      return null;
    }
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
      if (current.some((existing) => existing.id === item.id)) {
        return state;
      }
      const nextQueue = [item, ...current].slice(0, MAX_QUEUED_FOLLOWUPS);
      return {
        queuesByThread: setThreadFollowupQueue(
          state.queuesByThread,
          threadId,
          nextQueue,
        ),
      };
    });
  },
  remove(threadId, id) {
    set((state) => {
      const current = state.queuesByThread[threadId];
      if (!current) return state;
      return {
        queuesByThread: setThreadFollowupQueue(
          state.queuesByThread,
          threadId,
          removeQueuedFollowup(current, id),
        ),
      };
    });
  },
  setThreadBusy(threadId, busy) {
    set((state) => {
      const currentBusy = Boolean(state.wasBusyByThread[threadId]);
      if (currentBusy === busy) return state;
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
    if (get().dispatchingThreads[threadId]) {
      return false;
    }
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
  reset() {
    set({
      queuesByThread: {},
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
    if (item.kind === "assistant_text" && item.text.trim().length > 0) {
      chunks.push(item.text.trim());
    }
  }
  if (chunks.length > 0) {
    return chunks.join("\n\n");
  }
  return turn.response?.trim() ?? "";
}

export interface FollowupEnqueueMessages {
  providerSwitchBlocked: string;
  attachmentsBlocked: string;
  queueFull: string;
}

// Validates and enqueues a composer snapshot while intercepting `/compact`, pending switches, and attachments.
export function enqueueComposerFollowup(params: {
  threadId: string;
  editorHandle: ComposerEditorHandle | null | undefined;
  hasAttachmentsPendingOrReady: boolean;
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
    hasAttachmentsPendingOrReady,
    hasPendingProviderSwitch,
    onCompact,
    messages,
  } = params;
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
  if (hasAttachmentsPendingOrReady) {
    drafts.setThreadSendError(threadId, messages.attachmentsBlocked);
    return;
  }
  const outcome = useFollowupQueueStore
    .getState()
    .enqueue(threadId, snapshot.prompt, snapshot.references);
  if (outcome.added) {
    drafts.setThreadDraft(threadId, "", null);
    drafts.setThreadSendError(threadId, null);
    editorHandle?.clear();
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
  onSendDirectPrompt: (
    prompt: string,
    references?: readonly WorkspaceReference[],
  ) => Promise<boolean>;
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
  // Keep `wasBusyByThread` armed across transient blockers so clearing them flushes the queue.
  if (exitSettling || hasPendingRequests || hasPendingProviderSwitch) {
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

  void onSendDirectPrompt(next.text, next.references ?? [])
    .then(
      (dispatched) => {
        if (!dispatched) {
          useFollowupQueueStore.getState().requeueFront(threadId, next);
        }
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
  onSendDirectPrompt: (
    prompt: string,
    references?: readonly WorkspaceReference[],
  ) => Promise<boolean>;
}): void {
  const {
    threadId,
    snapshot,
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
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
  });
}

// React hook managing per-thread bounded follow-up queue, auto-dispatch on turn completion, and edit-and-resend.
export function useThreadDailyDriver(params: {
  threadId: string;
  turns: readonly Turn[];
  snapshotHydrated: boolean;
  activeTurnRunning: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  hasAttachmentsPendingOrReady?: boolean;
  hasPendingProviderSwitch?: boolean;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  onCompact?: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean> | boolean;
  onSendDirectPrompt: (
    prompt: string,
    references?: readonly WorkspaceReference[],
  ) => Promise<boolean>;
}) {
  const {
    threadId,
    turns,
    snapshotHydrated,
    activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests,
    hasAttachmentsPendingOrReady = false,
    hasPendingProviderSwitch = false,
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

  const handleEnqueueFollowup = useCallback(() => {
    enqueueComposerFollowup({
      threadId,
      editorHandle: composerEditorRef.current,
      hasAttachmentsPendingOrReady,
      hasPendingProviderSwitch,
      onCompact,
      messages: {
        providerSwitchBlocked: t("thread.followupProviderSwitchBlocked"),
        attachmentsBlocked: t("thread.followupAttachmentsBlocked"),
        queueFull: t("thread.followupQueueFull", {
          max: MAX_QUEUED_FOLLOWUPS,
        }),
      },
    });
  }, [
    composerEditorRef,
    hasAttachmentsPendingOrReady,
    hasPendingProviderSwitch,
    onCompact,
    t,
    threadId,
  ]);

  const handleRemoveQueuedFollowup = useCallback(
    (id: string) => {
      useFollowupQueueStore.getState().remove(threadId, id);
    },
    [threadId],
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
  });
  projectionDriverParamsRef.current = {
    isArchived,
    exitSettling,
    hasPendingProviderSwitch,
    onSendDirectPrompt,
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
    });
  }, [
    activeTurnRunning,
    exitSettling,
    hasPendingProviderSwitch,
    hasPendingRequests,
    isArchived,
    onSendDirectPrompt,
    queuedFollowups.length,
    snapshotHydrated,
    threadId,
    turns,
  ]);

  return {
    promptHistory,
    queuedFollowups,
    handleEnqueueFollowup,
    handleRemoveQueuedFollowup,
    handleEditAndResend,
  };
}
