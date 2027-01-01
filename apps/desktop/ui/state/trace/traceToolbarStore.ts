/**
 * Lightweight Zustand store coordinating Call Trace toolbar controls in `TitleBar`
 * (CJK-IME-safe search query, anomalies filter, refresh signal, and live trace status)
 * with the lazy-loaded `ThreadTraceView` without cross-domain sibling imports.
 */

import { create } from "zustand";

export interface TraceToolbarStatusPatch {
  anomalyCount: number;
  loading: boolean;
  refreshing: boolean;
  nativeSession: string | null;
}

export interface TraceToolbarStoreState {
  threadId: string | null;
  searchInput: string;
  searchQuery: string;
  searchComposing: boolean;
  onlyAnomalies: boolean;
  anomalyCount: number;
  loading: boolean;
  refreshing: boolean;
  nativeSession: string | null;
  refreshNonce: number;
  syncThread: (threadId: string | null) => void;
  setSearchInput: (value: string) => void;
  setSearchComposition: (composing: boolean, value: string) => void;
  toggleOnlyAnomalies: () => void;
  setOnlyAnomalies: (next: boolean | ((prev: boolean) => boolean)) => void;
  clearFilters: () => void;
  requestRefresh: () => void;
  syncTraceStatus: (status: TraceToolbarStatusPatch) => void;
  reset: () => void;
}

const INITIAL_TRACE_TOOLBAR_STATE = {
  threadId: null as string | null,
  searchInput: "",
  searchQuery: "",
  searchComposing: false,
  onlyAnomalies: false,
  anomalyCount: 0,
  loading: false,
  refreshing: false,
  nativeSession: null as string | null,
  refreshNonce: 0,
};

// Shared store synchronizing TitleBar trace search/filter/refresh controls with ThreadTraceView.
export const useTraceToolbarStore = create<TraceToolbarStoreState>((set) => ({
  ...INITIAL_TRACE_TOOLBAR_STATE,

  // Resets trace filters and status metadata whenever the active thread changes.
  syncThread: (threadId) =>
    set((state) => {
      if (state.threadId === threadId) return state;
      return {
        ...INITIAL_TRACE_TOOLBAR_STATE,
        threadId,
      };
    }),

  // Updates raw search input and commits the filter query immediately when not IME-composing.
  setSearchInput: (value) =>
    set((state) => ({
      searchInput: value,
      searchQuery: state.searchComposing ? state.searchQuery : value,
    })),

  // Tracks CJK IME composition boundaries and commits final search text on composition end.
  setSearchComposition: (composing, value) =>
    set((state) => ({
      searchComposing: composing,
      searchInput: composing ? state.searchInput : value,
      searchQuery: composing ? state.searchQuery : value,
    })),

  // Toggles the anomalies-only filter flag.
  toggleOnlyAnomalies: () =>
    set((state) => ({ onlyAnomalies: !state.onlyAnomalies })),

  // Sets the anomalies-only filter flag directly or via a functional updater.
  setOnlyAnomalies: (next) =>
    set((state) => ({
      onlyAnomalies:
        typeof next === "function" ? next(state.onlyAnomalies) : next,
    })),

  // Clears both search text and anomaly filter state.
  clearFilters: () =>
    set({
      searchInput: "",
      searchQuery: "",
      searchComposing: false,
      onlyAnomalies: false,
    }),

  // Increments the refresh counter so ThreadTraceView triggers a fresh trace fetch.
  requestRefresh: () =>
    set((state) => ({ refreshNonce: state.refreshNonce + 1 })),

  // Publishes derived anomaly count, loading/refreshing state, and external session ID from ThreadTraceView.
  syncTraceStatus: (status) =>
    set((state) => {
      if (
        state.anomalyCount === status.anomalyCount &&
        state.loading === status.loading &&
        state.refreshing === status.refreshing &&
        state.nativeSession === status.nativeSession
      ) {
        return state;
      }
      return {
        anomalyCount: status.anomalyCount,
        loading: status.loading,
        refreshing: status.refreshing,
        nativeSession: status.nativeSession,
      };
    }),

  // Restores initial store state cleanly.
  reset: () => set({ ...INITIAL_TRACE_TOOLBAR_STATE }),
}));
