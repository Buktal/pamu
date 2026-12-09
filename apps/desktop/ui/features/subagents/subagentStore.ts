/**
 * Zustand store managing per-thread multi-tab Subagent side-pane selection, lazy read-only detail
 * loading, live `subagentItemUpdated` streaming overlays, individual cancellation, and strict
 * 16-entry LRU caching (`MAX_CACHED_ENDED_SUBAGENTS_UI`) for ended subagents.
 */

import {
  MAX_CACHED_ENDED_SUBAGENTS_UI,
  type SubagentDetailItem,
  type SubagentStatus,
  type ThreadSubagentDetail,
  type ThreadSubagentSummary,
} from "@pamu/contracts";
import { create } from "zustand";
import { cancelThreadSubagent, getThreadSubagentDetail } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import { useLayoutStore } from "@/state";

export interface SubagentDetailEntry {
  status: "loading" | "loaded" | "error";
  detail: ThreadSubagentDetail | null;
  error: string | null;
}

export interface SubagentStoreState {
  openTabsByThread: Record<string, string[]>;
  activeTabByThread: Record<string, string | null>;
  detailsByKey: Record<string, SubagentDetailEntry>;
  endedLruOrder: string[];
  cancellingByKey: Record<string, boolean>;
  openSubagent: (threadId: string, subagentId: string) => void;
  selectSubagentTab: (threadId: string, subagentId: string) => void;
  closeSubagentTab: (threadId: string, subagentId: string) => void;
  loadSubagentDetail: (
    threadId: string,
    subagentId: string,
    options?: { force?: boolean },
  ) => Promise<void>;
  applyLiveSubagentSummary: (
    threadId: string,
    summary: ThreadSubagentSummary,
  ) => void;
  applyLiveSubagentItem: (
    threadId: string,
    subagentId: string,
    item: SubagentDetailItem,
  ) => void;
  cancelSubagent: (threadId: string, subagentId: string) => Promise<void>;
  reset: () => void;
}

// Builds a stable composite key scoping subagent detail caches by thread and subagent ID.
export function subagentCacheKey(threadId: string, subagentId: string): string {
  return `${threadId}:${subagentId}`;
}

// Returns true while a subagent is pending, actively running, or waiting on user approval.
export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

// Returns true once a subagent has reached a final terminal state eligible for ended LRU eviction.
export function isSubagentTerminalStatus(status: SubagentStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

// Touches an ended subagent cache key in LRU order and evicts oldest entries beyond `maxEnded`.
export function touchEndedSubagentLru(
  detailsByKey: Record<string, SubagentDetailEntry>,
  endedLruOrder: string[],
  key: string,
  maxEnded = MAX_CACHED_ENDED_SUBAGENTS_UI,
): {
  detailsByKey: Record<string, SubagentDetailEntry>;
  endedLruOrder: string[];
} {
  const nextOrder = endedLruOrder.filter((entry) => entry !== key);
  nextOrder.push(key);
  if (nextOrder.length <= maxEnded) {
    return { detailsByKey, endedLruOrder: nextOrder };
  }
  const evictCount = nextOrder.length - maxEnded;
  const evicted = nextOrder.slice(0, evictCount);
  const keptOrder = nextOrder.slice(evictCount);
  const nextDetails = { ...detailsByKey };
  for (const staleKey of evicted) {
    delete nextDetails[staleKey];
  }
  return { detailsByKey: nextDetails, endedLruOrder: keptOrder };
}

// Inserts or replaces one `SubagentDetailItem` preserving ascending `ordinal` order.
function upsertDetailItem(
  items: readonly SubagentDetailItem[],
  incoming: SubagentDetailItem,
): SubagentDetailItem[] {
  const index = items.findIndex((item) => item.itemId === incoming.itemId);
  if (index >= 0) {
    return items.map((item, idx) => (idx === index ? incoming : item));
  }
  const next = [...items, incoming];
  next.sort((a, b) => a.ordinal - b.ordinal);
  return next;
}

const INITIAL_STATE = {
  openTabsByThread: {} as Record<string, string[]>,
  activeTabByThread: {} as Record<string, string | null>,
  detailsByKey: {} as Record<string, SubagentDetailEntry>,
  endedLruOrder: [] as string[],
  cancellingByKey: {} as Record<string, boolean>,
};

// Renderer store coordinating multi-tab subagent inspection, lazy loading, live stream overlays, and 16-item LRU caching.
export const useSubagentStore = create<SubagentStoreState>((set, get) => ({
  ...INITIAL_STATE,

  // Opens or focuses a subagent tab in the right sibling side pane and triggers lazy detail hydration.
  openSubagent: (threadId, subagentId) => {
    set((state) => {
      const existing = state.openTabsByThread[threadId] ?? [];
      const nextTabs = existing.includes(subagentId)
        ? existing
        : [...existing, subagentId];
      return {
        openTabsByThread: { ...state.openTabsByThread, [threadId]: nextTabs },
        activeTabByThread: {
          ...state.activeTabByThread,
          [threadId]: subagentId,
        },
      };
    });
    useLayoutStore.getState().openSidePaneTab("subagents");
    void get().loadSubagentDetail(threadId, subagentId);
  },

  // Activates an already-open subagent tab and refreshes its LRU recency or fetches if evicted.
  selectSubagentTab: (threadId, subagentId) => {
    set((state) => ({
      activeTabByThread: { ...state.activeTabByThread, [threadId]: subagentId },
    }));
    const key = subagentCacheKey(threadId, subagentId);
    const entry = get().detailsByKey[key];
    if (entry?.status === "loaded" && entry.detail) {
      if (isSubagentTerminalStatus(entry.detail.subagent.status)) {
        set((state) =>
          touchEndedSubagentLru(state.detailsByKey, state.endedLruOrder, key),
        );
      }
      return;
    }
    void get().loadSubagentDetail(threadId, subagentId);
  },

  // Closes one open subagent tab and activates a neighboring tab (or returns to Files when none remain).
  closeSubagentTab: (threadId, subagentId) => {
    let remainingCount = 0;
    let nextActive: string | null = null;
    set((state) => {
      const existing = state.openTabsByThread[threadId] ?? [];
      const removedIndex = existing.indexOf(subagentId);
      if (removedIndex === -1) return state;
      const nextTabs = existing.filter((id) => id !== subagentId);
      remainingCount = nextTabs.length;
      const currentActive = state.activeTabByThread[threadId] ?? null;
      nextActive =
        currentActive === subagentId
          ? (nextTabs[Math.min(removedIndex, nextTabs.length - 1)] ?? null)
          : currentActive;
      return {
        openTabsByThread: { ...state.openTabsByThread, [threadId]: nextTabs },
        activeTabByThread: {
          ...state.activeTabByThread,
          [threadId]: nextActive,
        },
      };
    });
    if (
      remainingCount === 0 &&
      useLayoutStore.getState().sidePaneTab === "subagents"
    ) {
      useLayoutStore.getState().setSidePaneTab("files");
    } else if (nextActive) {
      void get().loadSubagentDetail(threadId, nextActive);
    }
  },

  // Fetches read-only trace detail on demand and enrolls terminal subagents in the 16-entry LRU cache.
  loadSubagentDetail: async (threadId, subagentId, options) => {
    const key = subagentCacheKey(threadId, subagentId);
    const existing = get().detailsByKey[key];
    if (!options?.force && existing?.status === "loading") return;
    if (
      !options?.force &&
      existing?.status === "loaded" &&
      existing.detail &&
      isSubagentTerminalStatus(existing.detail.subagent.status)
    ) {
      set((state) =>
        touchEndedSubagentLru(state.detailsByKey, state.endedLruOrder, key),
      );
      return;
    }

    set((state) => ({
      detailsByKey: {
        ...state.detailsByKey,
        [key]: {
          status: "loading",
          detail: state.detailsByKey[key]?.detail ?? null,
          error: null,
        },
      },
    }));

    try {
      const detail = await getThreadSubagentDetail({ threadId, subagentId });
      set((state) => {
        const nextDetails: Record<string, SubagentDetailEntry> = {
          ...state.detailsByKey,
          [key]: { status: "loaded", detail, error: null },
        };
        if (isSubagentTerminalStatus(detail.subagent.status)) {
          return touchEndedSubagentLru(nextDetails, state.endedLruOrder, key);
        }
        return {
          detailsByKey: nextDetails,
          endedLruOrder: state.endedLruOrder.filter((entry) => entry !== key),
        };
      });
    } catch (error) {
      set((state) => ({
        detailsByKey: {
          ...state.detailsByKey,
          [key]: {
            status: "error",
            detail: state.detailsByKey[key]?.detail ?? null,
            error: extractErrorMessage(error),
          },
        },
      }));
    }
  },

  // Applies a live `subagentUpdated` lifecycle summary onto any cached detail entry and updates LRU enrollment.
  applyLiveSubagentSummary: (threadId, summary) => {
    const key = subagentCacheKey(threadId, summary.id);
    set((state) => {
      const existing = state.detailsByKey[key];
      if (!existing?.detail) return state;
      const nextDetails: Record<string, SubagentDetailEntry> = {
        ...state.detailsByKey,
        [key]: {
          ...existing,
          detail: {
            ...existing.detail,
            subagent: summary,
          },
        },
      };
      if (isSubagentTerminalStatus(summary.status)) {
        return touchEndedSubagentLru(nextDetails, state.endedLruOrder, key);
      }
      return {
        detailsByKey: nextDetails,
        endedLruOrder: state.endedLruOrder.filter((entry) => entry !== key),
      };
    });
  },

  // Streams an incoming `subagentItemUpdated` delta directly into a loaded subagent detail cache entry.
  applyLiveSubagentItem: (threadId, subagentId, item) => {
    const key = subagentCacheKey(threadId, subagentId);
    set((state) => {
      const existing = state.detailsByKey[key];
      if (!existing?.detail) return state;
      const nextItems = upsertDetailItem(existing.detail.items, item);
      return {
        detailsByKey: {
          ...state.detailsByKey,
          [key]: {
            ...existing,
            detail: {
              ...existing.detail,
              subagent: {
                ...existing.detail.subagent,
                itemCount: nextItems.length,
                hasDetailedStream: true,
              },
              items: nextItems,
            },
          },
        },
      };
    });
  },

  // Requests cancellation of one active native subagent with duplicate-click protection.
  cancelSubagent: async (threadId, subagentId) => {
    const key = subagentCacheKey(threadId, subagentId);
    if (get().cancellingByKey[key]) return;
    set((state) => ({
      cancellingByKey: { ...state.cancellingByKey, [key]: true },
    }));
    try {
      await cancelThreadSubagent({ threadId, subagentId });
    } finally {
      set((state) => {
        const next = { ...state.cancellingByKey };
        delete next[key];
        return { cancellingByKey: next };
      });
    }
  },

  // Resets all subagent UI state and caches between test cases.
  reset: () => set({ ...INITIAL_STATE }),
}));
