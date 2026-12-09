/**
 * Unified single-call thread navigation and in-thread search coordinator.
 * Consolidates thread selection, projection turn anchoring, and primed in-thread search
 * into one atomic module call instead of multi-module nonce relays through `App.tsx`.
 */

import { create } from "zustand";
import { threadProjectionStore } from "@/agent/projection";
import { useDialogStore } from "./dialogStore";
import { useNavigationStore } from "./navigationStore";

export interface PrimedThreadSearch {
  query: string;
  turnId: string;
  matchKind?: "user" | "assistant";
  nonce: number;
}

export interface OpenSearchHitParams {
  threadId: string;
  workspaceId: string | null;
  turnId: string | null;
  query: string;
  matchKind?: "user" | "assistant";
}

export interface OpenThreadAtTurnParams {
  threadId: string;
  workspaceId?: string | null;
  turnId?: string | null;
}

export interface ThreadNavigationStoreState {
  subscribedThreadId: string | null;
  searchOpen: boolean;
  searchFocusNonce: number;
  primedSearch: PrimedThreadSearch | null;
  openSearchHit: (params: OpenSearchHitParams) => void;
  openThreadAtTurn: (params: OpenThreadAtTurnParams) => void;
  syncStageThread: (
    threadId: string | null,
    options?: { forceClear?: boolean },
  ) => void;
  setSearchOpen: (open: boolean) => void;
  toggleSearch: () => void;
  reset: () => void;
}

let nextPrimedNonce = 0;

// Zustand store coordinating active thread projection activation, anchored search jumps, and in-thread search bar state.
export const useThreadNavigationStore = create<ThreadNavigationStoreState>(
  (set, get) => ({
    subscribedThreadId: null,
    searchOpen: false,
    searchFocusNonce: 0,
    primedSearch: null,

    // Atomically selects a search-hit thread, anchors its projection turn, closes the search dialog, and primes in-thread search.
    openSearchHit: ({ threadId, workspaceId, turnId, query, matchKind }) => {
      useDialogStore.getState().setSearchDialogOpen(false);
      useNavigationStore
        .getState()
        .selectThread(threadId, workspaceId !== null ? workspaceId : undefined);

      const trimmedQuery = query.trim();
      if (turnId && trimmedQuery.length > 0) {
        nextPrimedNonce += 1;
        const nonce = nextPrimedNonce;
        set((state) => ({
          subscribedThreadId: threadId,
          searchOpen: true,
          searchFocusNonce: state.searchFocusNonce + 1,
          primedSearch: {
            query: trimmedQuery,
            turnId,
            matchKind,
            nonce,
          },
        }));
      } else {
        set({
          subscribedThreadId: threadId,
          searchOpen: false,
          primedSearch: null,
        });
      }

      void threadProjectionStore
        .getState()
        .activateThread(
          threadId,
          turnId ? { anchorTurnId: turnId } : undefined,
        );
    },

    // Navigates directly to a target thread and optionally anchors its timeline on a specific turn without priming search.
    openThreadAtTurn: ({ threadId, workspaceId, turnId }) => {
      useNavigationStore
        .getState()
        .selectThread(
          threadId,
          workspaceId !== undefined && workspaceId !== null
            ? workspaceId
            : undefined,
        );
      set({
        subscribedThreadId: threadId,
        searchOpen: false,
        primedSearch: null,
      });
      void threadProjectionStore
        .getState()
        .activateThread(
          threadId,
          turnId ? { anchorTurnId: turnId } : undefined,
        );
    },

    // Synchronizes the active thread projection stream with the mounted workspace stage without clobbering anchored jumps.
    syncStageThread: (threadId, options) => {
      const state = get();
      if (state.subscribedThreadId === threadId) {
        return;
      }
      // Preserve an active search-hit activation while React Query resolves the newly selected thread metadata.
      if (threadId === null && !options?.forceClear) {
        const nav = useNavigationStore.getState();
        if (
          nav.activeView === "home" &&
          nav.activeThreadId !== null &&
          nav.activeThreadId === state.subscribedThreadId
        ) {
          return;
        }
      }
      set({
        subscribedThreadId: threadId,
        searchOpen: false,
        primedSearch: null,
      });
      void threadProjectionStore.getState().activateThread(threadId);
    },

    // Opens or closes the active thread's Mod+F search bar, bumping focus when opening and clearing stale primed jumps on close.
    setSearchOpen: (open) =>
      set((state) => ({
        searchOpen: open,
        primedSearch: open ? state.primedSearch : null,
        searchFocusNonce: open
          ? state.searchFocusNonce + 1
          : state.searchFocusNonce,
      })),

    // Toggles the active thread's Mod+F search bar cleanly.
    toggleSearch: () => {
      const next = !get().searchOpen;
      get().setSearchOpen(next);
    },

    // Resets thread navigation and in-thread search state cleanly (primarily for test isolation).
    reset: () =>
      set({
        subscribedThreadId: null,
        searchOpen: false,
        searchFocusNonce: 0,
        primedSearch: null,
      }),
  }),
);
