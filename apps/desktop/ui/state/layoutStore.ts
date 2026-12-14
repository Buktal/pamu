/**
 * Dedicated Zustand store owning sidebar and right sibling side-pane layout state,
 * WebView `localStorage` persistence, and desktop responsive pane-sizing contracts.
 */

import { clamp } from "es-toolkit";
import { z } from "zod";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { ShellView } from "./navigationStore";

export type SidePaneTab = "files" | "changes";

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
  return clamp(size, MIN_SIDE_PANE_SIZE, MAX_SIDE_PANE_SIZE);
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

const PersistedSidePaneStateSchema = z.object({
  sidePaneOpen: z.boolean().optional(),
  sidePaneTab: z.enum(["files", "changes"]).optional(),
  sidePaneSize: z.number().optional(),
});

// Zustand store managing left sidebar visibility and persisted right sibling workspace side-pane state.
export const useLayoutStore = create<LayoutStoreState>()(
  persist(
    (set) => ({
      sidebarOpen: true,
      sidePaneOpen: false,
      sidePaneTab: "files",
      sidePaneSize: DEFAULT_SIDE_PANE_SIZE,

      // Toggles left sidebar visibility while preserving current search state.
      toggleSidebar: () =>
        set((state) => ({ sidebarOpen: !state.sidebarOpen })),

      // Explicitly sets left sidebar visibility.
      setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),

      // Toggles right sibling workspace side-pane visibility and persists the preference.
      toggleSidePane: () =>
        set((state) => ({ sidePaneOpen: !state.sidePaneOpen })),

      // Sets right sibling workspace side-pane visibility explicitly and persists the preference.
      setSidePaneOpen: (sidePaneOpen) => set({ sidePaneOpen }),

      // Switches the active right side-pane tab (`files` or `changes`) and persists the selection.
      setSidePaneTab: (sidePaneTab) => set({ sidePaneTab }),

      // Opens the right sibling side pane directly on a target tab and persists both flags.
      openSidePaneTab: (sidePaneTab) =>
        set({ sidePaneOpen: true, sidePaneTab }),

      // Persists a clamped right sibling side-pane percentage width after user drag resizing.
      setSidePaneSize: (size) => set({ sidePaneSize: clampSidePaneSize(size) }),
    }),
    {
      name: SIDE_PANE_STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state) => ({
        sidePaneOpen: state.sidePaneOpen,
        sidePaneTab: state.sidePaneTab,
        sidePaneSize: state.sidePaneSize,
      }),
      merge: (persisted, current) => {
        const parsed = PersistedSidePaneStateSchema.safeParse(persisted);
        if (!parsed.success) return current;
        return {
          ...current,
          sidePaneOpen: parsed.data.sidePaneOpen ?? current.sidePaneOpen,
          sidePaneTab: parsed.data.sidePaneTab ?? current.sidePaneTab,
          sidePaneSize:
            parsed.data.sidePaneSize !== undefined
              ? clampSidePaneSize(parsed.data.sidePaneSize)
              : current.sidePaneSize,
        };
      },
    },
  ),
);
