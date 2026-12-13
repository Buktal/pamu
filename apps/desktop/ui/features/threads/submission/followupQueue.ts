/**
 * Bounded per-thread follow-up queue (Zustand store surviving view unmounts),
 * empty-composer prompt history recall stepper, and assistant turn Markdown extraction
 * helpers for thread daily-driver workflows.
 */

import type { Turn } from "@pamu/contracts";
import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { setBoundedMapEntry } from "@/lib/utils";
import { appToast, useDraftStore } from "@/state";
import type { ComposerEditorHandle } from "../composer-editor/ComposerEditor";

/** Maximum queued follow-up messages buffered per thread while a turn is streaming. */
export const MAX_QUEUED_FOLLOWUPS = 16;

/** Maximum distinct threads retaining non-empty follow-up queues simultaneously in memory. */
export const MAX_QUEUED_THREADS = 64;

export interface QueuedFollowupItem {
  id: string;
  text: string;
}

const EMPTY_FOLLOWUP_QUEUE: QueuedFollowupItem[] = [];

// Updates one thread's follow-up queue, pruning empty entries and enforcing `MAX_QUEUED_THREADS` FIFO eviction.
export function setThreadFollowupQueue(
  current: Readonly<Record<string, QueuedFollowupItem[]>>,
  threadId: string,
  nextQueue: QueuedFollowupItem[],
  maxThreads: number = MAX_QUEUED_THREADS,
): Record<string, QueuedFollowupItem[]> {
  const next: Record<string, QueuedFollowupItem[]> = { ...current };
  delete next[threadId];
  if (nextQueue.length > 0) {
    next[threadId] = nextQueue;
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

let nextQueueItemSeq = 1;

// Enqueues one trimmed follow-up message up to `MAX_QUEUED_FOLLOWUPS`.
export function enqueueFollowup(
  queue: readonly QueuedFollowupItem[],
  rawText: string,
  maxItems: number = MAX_QUEUED_FOLLOWUPS,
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
  enqueue: (
    threadId: string,
    rawText: string,
  ) => { added: boolean; reason?: "empty" | "full" };
  dequeue: (threadId: string) => QueuedFollowupItem | null;
  requeueFront: (threadId: string, item: QueuedFollowupItem) => void;
  remove: (threadId: string, id: string) => void;
  reset: () => void;
}

/** Persistent in-memory Zustand store retaining bounded per-thread follow-up queues across route switches. */
export const useFollowupQueueStore = create<FollowupQueueState>((set, get) => ({
  queuesByThread: {},
  enqueue(threadId, rawText) {
    const current = get().queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE;
    const result = enqueueFollowup(current, rawText);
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
  reset() {
    set({ queuesByThread: {} });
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

// React hook managing per-thread bounded follow-up queue, auto-dispatch on turn completion, and edit-and-resend.
export function useThreadDailyDriver(params: {
  threadId: string;
  turns: readonly Turn[];
  activeTurnRunning: boolean;
  isArchived: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  onSendDirectPrompt: (prompt: string) => Promise<boolean>;
}) {
  const {
    threadId,
    turns,
    activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests,
    composerEditorRef,
    onSendDirectPrompt,
  } = params;
  const { t } = useTranslation();
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const promptHistory = useMemo(() => buildThreadPromptHistory(turns), [turns]);
  const queuedFollowups = useFollowupQueueStore(
    (state) => state.queuesByThread[threadId] ?? EMPTY_FOLLOWUP_QUEUE,
  );
  const wasBusyByThreadRef = useRef<Map<string, boolean>>(new Map());
  const dispatchingThreadsRef = useRef<Set<string>>(new Set());

  const handleEnqueueFollowup = useCallback(() => {
    const raw =
      composerEditorRef.current?.getSnapshot().text ??
      useDraftStore.getState().threadDrafts[threadId] ??
      "";
    const outcome = useFollowupQueueStore.getState().enqueue(threadId, raw);
    if (outcome.added) {
      setThreadDraft(threadId, "", null);
      composerEditorRef.current?.clear();
    } else if (outcome.reason === "full") {
      appToast.info(
        t("thread.followupQueueFull", { max: MAX_QUEUED_FOLLOWUPS }),
      );
    }
  }, [composerEditorRef, setThreadDraft, t, threadId]);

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

  useEffect(() => {
    const wasBusy = wasBusyByThreadRef.current.get(threadId) === true;
    setBoundedMapEntry(
      wasBusyByThreadRef.current,
      threadId,
      activeTurnRunning,
      MAX_QUEUED_THREADS,
    );
    if (!wasBusy || activeTurnRunning) return;
    if (
      isArchived ||
      exitSettling ||
      hasPendingRequests ||
      queuedFollowups.length === 0 ||
      dispatchingThreadsRef.current.has(threadId)
    ) {
      return;
    }
    const lastTurn = turns[turns.length - 1];
    if (lastTurn && lastTurn.status !== "completed") return;
    const next = useFollowupQueueStore.getState().dequeue(threadId);
    if (!next) return;

    dispatchingThreadsRef.current.add(threadId);
    void onSendDirectPrompt(next.text)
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
        dispatchingThreadsRef.current.delete(threadId);
      });
  }, [
    activeTurnRunning,
    exitSettling,
    hasPendingRequests,
    isArchived,
    onSendDirectPrompt,
    queuedFollowups,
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
