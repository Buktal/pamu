/**
 * Thread-scoped in-memory store for multi-question interaction drafts (ADR 0003).
 * Enforces an explicit 20-request LRU cap and tracks request ownership per thread so closed requests are pruned even after thread switches.
 */
import { create } from "zustand";
import { upsertLruRecord } from "@/lib/utils";
import {
  MAX_CACHED_INTERACTION_DRAFTS,
  type QuestionRequestDraft,
} from "./interactionModel";

interface StoredQuestionDraft {
  threadId: string;
  answers: QuestionRequestDraft;
}

interface QuestionDraftStoreState {
  drafts: Record<string, StoredQuestionDraft>;
  draftOrder: string[];
  setQuestionDraft: (
    threadId: string,
    requestId: string,
    answers: QuestionRequestDraft,
  ) => void;
  clearQuestionDraft: (requestId: string) => void;
  clearThreadDrafts: (threadId: string) => void;
  pruneThreadClosedDrafts: (
    threadId: string,
    openRequestIds: readonly string[],
  ) => void;
}

// Zustand store holding bounded per-request multi-question form drafts inside WebView memory.
export const useQuestionDraftStore = create<QuestionDraftStoreState>((set) => ({
  drafts: {},
  draftOrder: [],

  // Persists or updates one multi-question draft under the bounded 20-entry LRU cap.
  setQuestionDraft: (threadId, requestId, answers) =>
    set((state) => {
      const { record, order } = upsertLruRecord(
        state.drafts,
        state.draftOrder,
        requestId,
        { threadId, answers },
        null,
        MAX_CACHED_INTERACTION_DRAFTS,
      );
      return { drafts: record, draftOrder: order };
    }),

  // Removes one request's cached draft immediately upon reply, dismissal, or expiry.
  clearQuestionDraft: (requestId) =>
    set((state) => {
      if (!(requestId in state.drafts)) return state;
      const next = { ...state.drafts };
      delete next[requestId];
      return {
        drafts: next,
        draftOrder: state.draftOrder.filter((id) => id !== requestId),
      };
    }),

  // Removes all cached multi-question drafts owned by a deleted or archived thread.
  clearThreadDrafts: (threadId) =>
    set((state) => {
      let changed = false;
      const next: Record<string, StoredQuestionDraft> = {};
      for (const [requestId, entry] of Object.entries(state.drafts)) {
        if (entry.threadId === threadId) {
          changed = true;
          continue;
        }
        next[requestId] = entry;
      }
      if (!changed) return state;
      return {
        drafts: next,
        draftOrder: state.draftOrder.filter((id) => id in next),
      };
    }),

  // Prunes any cached drafts belonging to threadId whose requests are no longer open in the authoritative snapshot.
  pruneThreadClosedDrafts: (threadId, openRequestIds) =>
    set((state) => {
      const openSet = new Set(openRequestIds);
      let changed = false;
      const next: Record<string, StoredQuestionDraft> = {};
      for (const [requestId, entry] of Object.entries(state.drafts)) {
        if (entry.threadId === threadId && !openSet.has(requestId)) {
          changed = true;
          continue;
        }
        next[requestId] = entry;
      }
      if (!changed) return state;
      return {
        drafts: next,
        draftOrder: state.draftOrder.filter((id) => id in next),
      };
    }),
}));
