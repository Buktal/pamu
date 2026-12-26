/**
 * Zustand store managing per-thread pending provider switch drafts, non-destructive handoff
 * previews (`previewProviderSwitch`), target model/effort overrides, subagent cancellation confirmation,
 * and atomic commit (`commitProviderSwitch`) immediately prior to sending the next turn.
 */

import type {
  CommitProviderSwitchResult,
  ProviderAccentColor,
  ProviderKind,
  ProviderSwitchPreview,
} from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { create } from "zustand";
import { commitProviderSwitch, previewProviderSwitch } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import { MAX_CACHED_THREADS, upsertLruRecord } from "@/lib/utils";

export interface SwitchTargetOption {
  instanceId: string;
  displayName: string;
  provider: string;
  providerKind?: ProviderKind;
  accentColor?: ProviderAccentColor | null;
  defaultModelId?: string | null;
  defaultReasoningEffort?: string | null;
}

export interface PendingProviderSwitchDraft {
  targetInstanceId: string;
  targetDisplayName: string;
  targetProvider: string;
  targetProviderKind?: ProviderKind;
  targetAccentColor?: ProviderAccentColor | null;
  targetModelId: string | null;
  targetReasoningEffort: string | null;
  carryContext: boolean;
  isRepairMode: boolean;
  preview: ProviderSwitchPreview | null;
  loadingPreview: boolean;
  previewError: string | null;
  committing: boolean;
  commitError: string | null;
}

interface ProviderSwitchStoreState {
  draftsByThread: Record<string, PendingProviderSwitchDraft>;
  draftOrder: string[];
  startSwitch: (
    threadId: string,
    target: SwitchTargetOption,
    options?: { isRepairMode?: boolean; carryContext?: boolean },
  ) => Promise<void>;
  setCarryContext: (threadId: string, carryContext: boolean) => Promise<void>;
  setTargetExecutionSettings: (
    threadId: string,
    next: { modelId: string | null; reasoningEffort: string | null },
  ) => void;
  cancelSwitch: (threadId: string) => void;
  commitSwitch: (
    threadId: string,
  ) => Promise<CommitProviderSwitchResult | null>;
  reset: () => void;
}

// Monotonic per-thread request counter guarding against stale preview responses.
const previewSeqByThread = new LRUCache<string, number>({
  max: MAX_CACHED_THREADS,
});

// Fetches and stores a fresh `ProviderSwitchPreview` for the active pending draft on `threadId`.
async function refreshDraftPreview(
  threadId: string,
  set: (
    updater: (
      state: ProviderSwitchStoreState,
    ) => Partial<ProviderSwitchStoreState>,
  ) => void,
  get: () => ProviderSwitchStoreState,
): Promise<void> {
  const current = get().draftsByThread[threadId];
  if (!current) return;
  const seq = (previewSeqByThread.get(threadId) ?? 0) + 1;
  previewSeqByThread.set(threadId, seq);

  set((state) => {
    const draft = state.draftsByThread[threadId];
    if (!draft) return state;
    return {
      draftsByThread: {
        ...state.draftsByThread,
        [threadId]: {
          ...draft,
          loadingPreview: true,
          previewError: null,
        },
      },
    };
  });

  try {
    const preview = await previewProviderSwitch({
      threadId,
      targetInstanceId: current.targetInstanceId,
      targetModelId: current.targetModelId,
      carryContext: current.carryContext,
    });
    if (previewSeqByThread.get(threadId) !== seq) return;
    set((state) => {
      const draft = state.draftsByThread[threadId];
      if (!draft) return state;
      return {
        draftsByThread: {
          ...state.draftsByThread,
          [threadId]: {
            ...draft,
            preview,
            loadingPreview: false,
            previewError: null,
          },
        },
      };
    });
  } catch (error) {
    if (previewSeqByThread.get(threadId) !== seq) return;
    set((state) => {
      const draft = state.draftsByThread[threadId];
      if (!draft) return state;
      return {
        draftsByThread: {
          ...state.draftsByThread,
          [threadId]: {
            ...draft,
            loadingPreview: false,
            previewError: extractErrorMessage(error),
          },
        },
      };
    });
  }
}

// Atomically commits one staged provider switch via IPC and clears its draft on success.
async function runCommitSwitch(
  threadId: string,
  set: (
    updater: (
      state: ProviderSwitchStoreState,
    ) => Partial<ProviderSwitchStoreState>,
  ) => void,
  get: () => ProviderSwitchStoreState,
): Promise<CommitProviderSwitchResult | null> {
  const draft = get().draftsByThread[threadId];
  if (!draft || draft.committing) return null;
  set((state) => {
    const current = state.draftsByThread[threadId];
    if (!current) return state;
    return {
      draftsByThread: {
        ...state.draftsByThread,
        [threadId]: {
          ...current,
          committing: true,
          commitError: null,
        },
      },
    };
  });
  try {
    const result = await commitProviderSwitch({
      threadId,
      targetInstanceId: draft.targetInstanceId,
      targetModelId: draft.targetModelId,
      targetReasoningEffort: draft.targetReasoningEffort,
      carryContext: draft.carryContext,
    });
    previewSeqByThread.delete(threadId);
    set((state) => {
      const next = { ...state.draftsByThread };
      delete next[threadId];
      return {
        draftsByThread: next,
        draftOrder: state.draftOrder.filter((id) => id !== threadId),
      };
    });
    return result;
  } catch (error) {
    const message = extractErrorMessage(error);
    set((state) => {
      const current = state.draftsByThread[threadId];
      if (!current) return state;
      return {
        draftsByThread: {
          ...state.draftsByThread,
          [threadId]: {
            ...current,
            committing: false,
            commitError: message,
          },
        },
      };
    });
    throw error;
  }
}

export const useProviderSwitchStore = create<ProviderSwitchStoreState>(
  (set, get) => ({
    draftsByThread: {},
    draftOrder: [],

    // Stages a non-destructive provider switch draft for `threadId` and computes its handoff preview.
    async startSwitch(threadId, target, options) {
      const carryContext = options?.carryContext ?? true;
      const isRepairMode = options?.isRepairMode ?? false;
      set((state) => {
        const next = upsertLruRecord(
          state.draftsByThread,
          state.draftOrder,
          threadId,
          {
            targetInstanceId: target.instanceId,
            targetDisplayName: target.displayName,
            targetProvider: target.provider,
            targetProviderKind: target.providerKind,
            targetAccentColor: target.accentColor ?? null,
            targetModelId: target.defaultModelId ?? null,
            targetReasoningEffort: target.defaultReasoningEffort ?? null,
            carryContext,
            isRepairMode,
            preview: null,
            loadingPreview: true,
            previewError: null,
            committing: false,
            commitError: null,
          },
          threadId,
          MAX_CACHED_THREADS,
        );
        return { draftsByThread: next.record, draftOrder: next.order };
      });
      await refreshDraftPreview(threadId, set, get);
    },

    // Toggles whether the staged switch carries deterministic conversation history and updates the preview.
    async setCarryContext(threadId, carryContext) {
      const existing = get().draftsByThread[threadId];
      if (!existing || existing.carryContext === carryContext) return;
      set((state) => {
        const draft = state.draftsByThread[threadId];
        if (!draft) return state;
        return {
          draftsByThread: {
            ...state.draftsByThread,
            [threadId]: {
              ...draft,
              carryContext,
            },
          },
        };
      });
      await refreshDraftPreview(threadId, set, get);
    },

    // Updates target model or reasoning effort overrides on the staged switch draft without mutating the old thread.
    setTargetExecutionSettings(threadId, next) {
      set((state) => {
        const draft = state.draftsByThread[threadId];
        if (!draft) return state;
        return {
          draftsByThread: {
            ...state.draftsByThread,
            [threadId]: {
              ...draft,
              targetModelId: next.modelId,
              targetReasoningEffort: next.reasoningEffort,
            },
          },
        };
      });
    },

    // Discards the pending switch draft for `threadId` with zero backend side effects.
    cancelSwitch(threadId) {
      previewSeqByThread.delete(threadId);
      set((state) => {
        if (!(threadId in state.draftsByThread)) return state;
        const next = { ...state.draftsByThread };
        delete next[threadId];
        return {
          draftsByThread: next,
          draftOrder: state.draftOrder.filter((id) => id !== threadId),
        };
      });
    },

    // Atomically commits the staged provider switch via IPC and clears the draft on success.
    async commitSwitch(threadId) {
      return runCommitSwitch(threadId, set, get);
    },

    // Clears all pending switch drafts (used in tests and full runtime resets).
    reset() {
      previewSeqByThread.clear();
      set({ draftsByThread: {}, draftOrder: [] });
    },
  }),
);
