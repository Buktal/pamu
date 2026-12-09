/**
 * Dedicated Zustand store owning sidebar and right sibling side-pane layout state,
 * WebView `localStorage` persistence, and desktop responsive pane-sizing contracts.
 */

import { create } from "zustand";
import type { ShellView } from "./navigationStore";

export type SidePaneTab = "files" | "changes" | "subagents";

export const DEFAULT_SIDE_PANE_SIZE = 38;
export const MIN_SIDE_PANE_SIZE = 22;
export const MAX_SIDE_PANE_SIZE = 65;

/** Single source of truth for desktop pane minimum pixel budgets (verified against 800x560 narrow windows). */
export const WORKSPACE_LAYOUT_CONSTRAINTS = {
  topBarHeight: 44,
  outerFrameVerticalPadding: 12,
  minStageHeight: 160,
  minTerminalHeight: 140,
  minMainWidth: 280,
  minSidePaneWidth: 240,
  resizeHandleSize: 6,
  narrowViewportWidth: 800,
  narrowViewportHeight: 560,
} as const;

const SIDE_PANE_STORAGE_KEY = "pamu.sidePaneState.v1";

interface PersistedSidePaneState {
  open: boolean;
  tab: SidePaneTab;
  size: number;
}

export interface LayoutStoreState {
  sidebarOpen: boolean;
  sidePaneOpen: boolean;
  sidePaneTab: SidePaneTab;
  sidePaneSize: number;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidePane: () => void;
  setSidePaneOpen: (open: boolean) => void;
  setSidePaneTab: (tab: SidePaneTab) => void;
  openSidePaneTab: (tab: SidePaneTab) => void;
  setSidePaneSize: (size: number) => void;
}

export interface ShellPaneVisibility {
  canShowSidePane: boolean;
  showRightSidePane: boolean;
  showTerminalDrawer: boolean;
}

// Clamps a persisted or dragged side-pane width percentage within safe desktop layout bounds.
export function clampSidePaneSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_SIDE_PANE_SIZE;
  return Math.min(MAX_SIDE_PANE_SIZE, Math.max(MIN_SIDE_PANE_SIZE, size));
}

// Computes orthogonal side-pane and terminal-drawer visibility so both hide cleanly in Settings and Onboarding.
export function computeShellPaneVisibility(params: {
  activeView: ShellView;
  showOnboarding: boolean;
  initialProbing: boolean;
  onboardingEngaged: boolean;
  sidePaneOpen: boolean;
  terminalDrawerOpen: boolean;
}): ShellPaneVisibility {
  const canShowSidePane =
    params.activeView === "home" &&
    !params.showOnboarding &&
    !(params.initialProbing && !params.onboardingEngaged);
  return {
    canShowSidePane,
    showRightSidePane: canShowSidePane && params.sidePaneOpen,
    showTerminalDrawer: canShowSidePane && params.terminalDrawerOpen,
  };
}

// Safely hydrates side-pane open, tab, and width state from WebView localStorage when available.
function loadPersistedSidePaneState(): PersistedSidePaneState {
  const fallback: PersistedSidePaneState = {
    open: false,
    tab: "files",
    size: DEFAULT_SIDE_PANE_SIZE,
  };
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(SIDE_PANE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const record = parsed as Record<string, unknown>;
    return {
      open: typeof record.open === "boolean" ? record.open : fallback.open,
      tab:
        record.tab === "files" || record.tab === "changes"
          ? record.tab
          : fallback.tab,
      size:
        typeof record.size === "number"
          ? clampSidePaneSize(record.size)
          : fallback.size,
    };
  } catch {
    return fallback;
  }
}

// Safely writes side-pane layout preferences to WebView localStorage without throwing in private/test environments.
function savePersistedSidePaneState(state: PersistedSidePaneState): void {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return;
  }
  try {
    // Subagent tabs are thread-scoped; persist `files` as the safe reload fallback when `subagents` is active.
    const persistedTab: PersistedSidePaneState["tab"] =
      state.tab === "subagents" ? "files" : state.tab;
    window.localStorage.setItem(
      SIDE_PANE_STORAGE_KEY,
      JSON.stringify({ ...state, tab: persistedTab }),
    );
  } catch {
    // Ignore storage quota or sandbox errors cleanly.
  }
}

const INITIAL_SIDE_PANE_STATE = loadPersistedSidePaneState();

// Zustand store managing left sidebar visibility and persisted right sibling workspace side-pane state.
export const useLayoutStore = create<LayoutStoreState>((set) => ({
  sidebarOpen: true,
  sidePaneOpen: INITIAL_SIDE_PANE_STATE.open,
  sidePaneTab: INITIAL_SIDE_PANE_STATE.tab,
  sidePaneSize: INITIAL_SIDE_PANE_STATE.size,

  // Toggles left sidebar visibility while preserving current search state.
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

  // Explicitly sets left sidebar visibility.
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),

  // Toggles right sibling workspace side-pane visibility and persists the preference.
  toggleSidePane: () =>
    set((state) => {
      const nextOpen = !state.sidePaneOpen;
      savePersistedSidePaneState({
        open: nextOpen,
        tab: state.sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneOpen: nextOpen };
    }),

  // Sets right sibling workspace side-pane visibility explicitly and persists the preference.
  setSidePaneOpen: (sidePaneOpen) =>
    set((state) => {
      savePersistedSidePaneState({
        open: sidePaneOpen,
        tab: state.sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneOpen };
    }),

  // Switches the active right side-pane tab (`files` or `changes`) and persists the selection.
  setSidePaneTab: (sidePaneTab) =>
    set((state) => {
      savePersistedSidePaneState({
        open: state.sidePaneOpen,
        tab: sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneTab };
    }),

  // Opens the right sibling side pane directly on a target tab and persists both flags.
  openSidePaneTab: (sidePaneTab) =>
    set((state) => {
      savePersistedSidePaneState({
        open: true,
        tab: sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneOpen: true, sidePaneTab };
    }),

  // Persists a clamped right sibling side-pane percentage width after user drag resizing.
  setSidePaneSize: (size) =>
    set((state) => {
      const clamped = clampSidePaneSize(size);
      savePersistedSidePaneState({
        open: state.sidePaneOpen,
        tab: state.sidePaneTab,
        size: clamped,
      });
      return { sidePaneSize: clamped };
    }),
}));
