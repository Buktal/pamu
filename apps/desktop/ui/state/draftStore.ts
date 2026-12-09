/**
 * Pure in-memory bounded composer draft storage and per-thread ephemeral send-error store
 * (ADR 0003: never written to localStorage or disk).
 * Enforces an explicit 64-thread LRU eviction cap and a 256 KiB UTF-8 per-draft byte limit
 * with Unicode-scalar-safe truncation so surrogate pairs and CJK characters are never corrupted.
 */

import type { WorkspaceReference } from "@pamu/contracts";
import { create } from "zustand";
import {
  MAX_CACHED_THREADS,
  upsertLruRecord,
  utf8ByteLength,
} from "@/lib/utils";
import { useNavigationStore } from "./navigationStore";

export { utf8ByteLength };

/** Maximum number of threads whose unsent composer drafts are retained simultaneously in memory. */
export const MAX_THREAD_DRAFTS = 64;

/** Maximum UTF-8 byte length allowed for one thread's in-memory composer draft (256 KiB). */
export const MAX_THREAD_DRAFT_BYTES = 256 * 1024;

export interface ComposerRichDraft {
  editorStateJson: string;
  references: WorkspaceReference[];
}

export interface DraftTruncationResult {
  text: string;
  truncated: boolean;
  byteLength: number;
}

export interface BoundedDraftState {
  drafts: Record<string, string>;
  richDrafts?: Record<string, ComposerRichDraft>;
  order: string[];
  truncated: Record<string, true>;
}

export interface DraftStoreState {
  threadDrafts: Record<string, string>;
  threadRichDrafts: Record<string, ComposerRichDraft>;
  threadDraftOrder: string[];
  threadDraftTruncated: Record<string, true>;
  threadSendErrors: Record<string, string>;
  threadSendErrorOrder: string[];
  setThreadDraft: (
    threadId: string,
    draft: string,
    richDraft?: ComposerRichDraft | null,
  ) => void;
  dismissThreadDraftTruncated: (threadId: string) => void;
  setThreadSendError: (threadId: string, error: string | null) => void;
  clearThreadEphemeralState: (threadId: string) => void;
  reset: () => void;
}

const ephemeralCleaners = new Map<string, (threadId: string) => void>();

// Registers a keyed feature-owned cleanup callback invoked when a thread's ephemeral state is purged.
export function registerThreadEphemeralCleaner(
  id: string,
  cleaner: (threadId: string) => void,
): () => void {
  ephemeralCleaners.set(id, cleaner);
  return () => {
    if (ephemeralCleaners.get(id) === cleaner) {
      ephemeralCleaners.delete(id);
    }
  };
}

// Truncates text on a Unicode scalar boundary so its UTF-8 encoding never exceeds maxBytes.
export function truncateDraftToUtf8ByteLimit(
  text: string,
  maxBytes: number = MAX_THREAD_DRAFT_BYTES,
): DraftTruncationResult {
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs take 2 code units -> 4 UTF-8 bytes).
  if (text.length * 3 <= maxBytes) {
    return { text, truncated: false, byteLength: utf8ByteLength(text) };
  }

  const fullBytes = utf8ByteLength(text);
  if (fullBytes <= maxBytes) {
    return { text, truncated: false, byteLength: fullBytes };
  }

  let usedBytes = 0;
  let offset = 0;
  while (offset < text.length) {
    const codePoint = text.codePointAt(offset);
    if (codePoint === undefined) break;
    const stepUnits = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    usedBytes += charBytes;
    offset += stepUnits;
  }

  return {
    text: text.slice(0, offset),
    truncated: true,
    byteLength: usedBytes,
  };
}

// Upserts one thread's draft (and optional serialized Lexical state) with 256 KiB UTF-8 truncation and 64-thread LRU eviction.
export function upsertBoundedDraft(
  state: BoundedDraftState,
  threadId: string,
  rawDraft: string,
  maxThreads: number = MAX_THREAD_DRAFTS,
  maxBytes: number = MAX_THREAD_DRAFT_BYTES,
  richDraft?: ComposerRichDraft | null,
): BoundedDraftState {
  const hasReferences = Boolean(richDraft && richDraft.references.length > 0);
  if (rawDraft.length === 0 && !hasReferences) {
    return removeBoundedDraft(state, threadId);
  }

  const { text, truncated } = truncateDraftToUtf8ByteLimit(rawDraft, maxBytes);
  const nextDrafts: Record<string, string> = {
    ...state.drafts,
    [threadId]: text,
  };
  const nextRichDrafts: Record<string, ComposerRichDraft> = {
    ...(state.richDrafts ?? {}),
  };
  // Only retain serialized Lexical JSON when the draft stayed within the 256 KiB UTF-8 budget.
  if (
    !truncated &&
    richDraft &&
    richDraft.editorStateJson.length > 0 &&
    utf8ByteLength(richDraft.editorStateJson) <= maxBytes
  ) {
    nextRichDrafts[threadId] = {
      editorStateJson: richDraft.editorStateJson,
      references: richDraft.references.map((ref) => ({ ...ref })),
    };
  } else {
    delete nextRichDrafts[threadId];
  }

  const nextOrder = state.order.filter((id) => id !== threadId);
  nextOrder.push(threadId);

  const nextTruncated: Record<string, true> = { ...state.truncated };
  if (truncated) {
    nextTruncated[threadId] = true;
  } else {
    delete nextTruncated[threadId];
  }

  while (nextOrder.length > maxThreads) {
    const victim = nextOrder.shift();
    if (victim !== undefined) {
      delete nextDrafts[victim];
      delete nextRichDrafts[victim];
      delete nextTruncated[victim];
    }
  }

  return {
    drafts: nextDrafts,
    richDrafts: nextRichDrafts,
    order: nextOrder,
    truncated: nextTruncated,
  };
}

// Removes a thread's draft, serialized rich state, LRU entry, and truncation notice immediately.
export function removeBoundedDraft(
  state: BoundedDraftState,
  threadId: string,
): BoundedDraftState {
  const hasDraft = threadId in state.drafts;
  const hasRich = Boolean(state.richDrafts && threadId in state.richDrafts);
  const hasTruncated = threadId in state.truncated;
  if (!hasDraft && !hasRich && !hasTruncated) {
    return state;
  }
  const nextDrafts = hasDraft ? { ...state.drafts } : state.drafts;
  if (hasDraft) delete nextDrafts[threadId];
  const nextRichDrafts = hasRich
    ? { ...(state.richDrafts ?? {}) }
    : state.richDrafts;
  if (hasRich && nextRichDrafts) delete nextRichDrafts[threadId];
  const nextTruncated = hasTruncated ? { ...state.truncated } : state.truncated;
  if (hasTruncated) delete nextTruncated[threadId];
  return {
    drafts: nextDrafts,
    richDrafts: nextRichDrafts,
    order:
      hasDraft || hasRich
        ? state.order.filter((id) => id !== threadId)
        : state.order,
    truncated: nextTruncated,
  };
}

// Dismisses the truncation warning banner for a thread without clearing its draft text.
export function clearDraftTruncatedNotice(
  state: BoundedDraftState,
  threadId: string,
): BoundedDraftState {
  if (!(threadId in state.truncated)) {
    return state;
  }
  const nextTruncated = { ...state.truncated };
  delete nextTruncated[threadId];
  return {
    drafts: state.drafts,
    richDrafts: state.richDrafts,
    order: state.order,
    truncated: nextTruncated,
  };
}

// Zustand store owning pure in-memory per-thread composer drafts and bounded send errors.
export const useDraftStore = create<DraftStoreState>((set) => ({
  threadDrafts: {},
  threadRichDrafts: {},
  threadDraftOrder: [],
  threadDraftTruncated: {},
  threadSendErrors: {},
  threadSendErrorOrder: [],

  // Keeps per-thread composer drafts purely in WebView memory (ADR 0003) with 64-thread LRU and 256 KiB cap.
  setThreadDraft: (threadId, draft, richDraft) =>
    set((state) => {
      const next = upsertBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
        draft,
        MAX_THREAD_DRAFTS,
        MAX_THREAD_DRAFT_BYTES,
        richDraft,
      );
      return {
        threadDrafts: next.drafts,
        threadRichDrafts: next.richDrafts ?? {},
        threadDraftOrder: next.order,
        threadDraftTruncated: next.truncated,
      };
    }),

  // Dismisses the 256 KiB truncation banner for one thread without modifying its draft text.
  dismissThreadDraftTruncated: (threadId) =>
    set((state) => {
      const next = clearDraftTruncatedNotice(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
      );
      return { threadDraftTruncated: next.truncated };
    }),

  // Stores or clears an ephemeral per-thread send error, bounded by MAX_CACHED_THREADS LRU eviction.
  setThreadSendError: (threadId, error) =>
    set((state) => {
      if (!error) {
        if (!(threadId in state.threadSendErrors)) return state;
        const next = { ...state.threadSendErrors };
        delete next[threadId];
        return {
          threadSendErrors: next,
          threadSendErrorOrder: state.threadSendErrorOrder.filter(
            (id) => id !== threadId,
          ),
        };
      }
      const { record, order } = upsertLruRecord(
        state.threadSendErrors,
        state.threadSendErrorOrder,
        threadId,
        error,
        useNavigationStore.getState().activeThreadId,
        MAX_CACHED_THREADS,
      );
      return { threadSendErrors: record, threadSendErrorOrder: order };
    }),

  // Purges all ephemeral composer drafts, registered attachment scopes, truncation flags, and send errors for one thread.
  clearThreadEphemeralState: (threadId) => {
    for (const cleaner of ephemeralCleaners.values()) {
      try {
        cleaner(threadId);
      } catch {
        // Isolate feature cleaner failures so core draft and send-error eviction always finishes.
      }
    }
    set((state) => {
      const nextDraftState = removeBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
      );
      const hasError = threadId in state.threadSendErrors;
      const draftChanged =
        nextDraftState.drafts !== state.threadDrafts ||
        nextDraftState.richDrafts !== state.threadRichDrafts ||
        nextDraftState.truncated !== state.threadDraftTruncated;
      if (!draftChanged && !hasError) return state;
      const nextErrors = hasError
        ? { ...state.threadSendErrors }
        : state.threadSendErrors;
      if (hasError) delete nextErrors[threadId];
      return {
        threadDrafts: nextDraftState.drafts,
        threadRichDrafts: nextDraftState.richDrafts ?? {},
        threadDraftOrder: nextDraftState.order,
        threadDraftTruncated: nextDraftState.truncated,
        threadSendErrors: nextErrors,
        threadSendErrorOrder: hasError
          ? state.threadSendErrorOrder.filter((id) => id !== threadId)
          : state.threadSendErrorOrder,
      };
    });
  },

  // Resets all ephemeral drafts and send errors cleanly (primarily for test isolation).
  reset: () =>
    set({
      threadDrafts: {},
      threadRichDrafts: {},
      threadDraftOrder: [],
      threadDraftTruncated: {},
      threadSendErrors: {},
      threadSendErrorOrder: [],
    }),
}));
