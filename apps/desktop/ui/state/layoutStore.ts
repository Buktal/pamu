/**
 * Dedicated Zustand store owning sidebar width/visibility, right sibling side-pane layout state,
 * WebView `localStorage` persistence, and desktop responsive pane-sizing/auto-collapse contracts.
 */

import type { HostPlatform } from "@pamu/contracts";
import { clamp } from "es-toolkit";
import { z } from "zod";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { ShellView } from "./navigationStore";

export type SidePaneTab = "files" | "changes";

export const DEFAULT_SIDE_PANE_SIZE = 44;
export const MIN_SIDE_PANE_SIZE = 22;
export const MAX_SIDE_PANE_SIZE = 65;

export const DEFAULT_SIDEBAR_WIDTH = 264;
export const MIN_SIDEBAR_WIDTH = 264;
export const SIDEBAR_MAX_WIDTH_RATIO = 0.5;
export const SIDEBAR_KEYBOARD_STEP = 16;

/** Single source of truth for desktop pane minimum pixel budgets (verified against 800x560 narrow windows). */
export const WORKSPACE_LAYOUT_CONSTRAINTS = {
  topBarHeight: 48,
  outerFrameVerticalPadding: 12,
  minStageHeight: 160,
  minTerminalHeight: 140,
  minMainWidth: 280,
  minSidePaneWidth: 240,
  autoCollapseSidePaneMainWidth: 480,
  autoCollapseSidebarMainWidth: 360,
  resizeHandleSize: 6,
  narrowViewportWidth: 800,
  narrowViewportHeight: 560,
} as const;

const LAYOUT_STORAGE_KEY = "pamu.sidePaneState.v1";

export interface LayoutStoreState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidePaneOpen: boolean;
  sidePaneTab: SidePaneTab;
  sidePaneSize: number;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number, viewportWidth?: number) => void;
  stepSidebarWidth: (deltaPx: number, viewportWidth?: number) => void;
  toggleSidePane: () => void;
  setSidePaneOpen: (open: boolean) => void;
  setSidePaneTab: (tab: SidePaneTab) => void;
  openSidePaneTab: (tab: SidePaneTab) => void;
  setSidePaneSize: (size: number) => void;
  applyNarrowViewportCollapse: (viewportWidth: number) => void;
}

export interface ShellPaneVisibility {
  canShowSidePane: boolean;
  showRightSidePane: boolean;
  showTerminalDrawer: boolean;
}

export interface NarrowCollapseDecision {
  collapseSidePane: boolean;
  collapseSidebar: boolean;
}

export interface PlatformShellChrome {
  sheetRadiusClass: string;
  outerPaddingClass: string;
  collapsedEdgePx: number;
}

// Resolves platform-specific canvas corner radius and outer frame inset (Windows 6px, macOS/Linux 12px/4px).
export function resolvePlatformShellChrome(
  platform: HostPlatform,
): PlatformShellChrome {
  if (platform === "windows") {
    return {
      sheetRadiusClass: "rounded-md",
      outerPaddingClass: "p-1.5",
      collapsedEdgePx: 6,
    };
  }
  return {
    sheetRadiusClass: "rounded-xl",
    outerPaddingClass: "p-1",
    collapsedEdgePx: 4,
  };
}

// Clamps a persisted or dragged side-pane width percentage within safe desktop layout bounds.
export function clampSidePaneSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_SIDE_PANE_SIZE;
  return clamp(size, MIN_SIDE_PANE_SIZE, MAX_SIDE_PANE_SIZE);
}

// Computes the maximum allowed sidebar pixel width (`50%` of viewport, never below `MIN_SIDEBAR_WIDTH`).
export function resolveMaxSidebarWidth(viewportWidth?: number): number {
  if (
    viewportWidth === undefined ||
    !Number.isFinite(viewportWidth) ||
    viewportWidth <= 0
  ) {
    return 600;
  }
  return Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.floor(viewportWidth * SIDEBAR_MAX_WIDTH_RATIO),
  );
}

// Clamps a dragged or persisted sidebar width between `MIN_SIDEBAR_WIDTH` (264px) and 50% of viewport width.
export function clampSidebarWidth(
  width: number,
  viewportWidth?: number,
): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  const max = resolveMaxSidebarWidth(viewportWidth);
  return Math.round(clamp(width, MIN_SIDEBAR_WIDTH, max));
}

// Evaluates sequential narrow-window auto-collapse: close side pane if main < 480px, then sidebar if still < 360px.
export function evaluateNarrowViewportCollapse(params: {
  viewportWidth: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidePaneOpen: boolean;
  sidePaneSize: number;
}): NarrowCollapseDecision {
  const { viewportWidth, sidebarOpen, sidebarWidth, sidePaneOpen } = params;
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return { collapseSidePane: false, collapseSidebar: false };
  }
  const activeSidebarPx = sidebarOpen
    ? clampSidebarWidth(sidebarWidth, viewportWidth)
    : 0;
  const stageWidth = Math.max(0, viewportWidth - activeSidebarPx - 12);
  const sidePanePx = sidePaneOpen
    ? Math.max(
        WORKSPACE_LAYOUT_CONSTRAINTS.minSidePaneWidth,
        Math.round((stageWidth * clampSidePaneSize(params.sidePaneSize)) / 100),
      )
    : 0;
  const mainWithBoth = stageWidth - sidePanePx;
  const collapseSidePane =
    sidePaneOpen &&
    mainWithBoth < WORKSPACE_LAYOUT_CONSTRAINTS.autoCollapseSidePaneMainWidth;
  const mainAfterSidePane = collapseSidePane ? stageWidth : mainWithBoth;
  const collapseSidebar =
    sidebarOpen &&
    mainAfterSidePane <
      WORKSPACE_LAYOUT_CONSTRAINTS.autoCollapseSidebarMainWidth;
  return { collapseSidePane, collapseSidebar };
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

const PersistedLayoutStateSchema = z.object({
  sidebarWidth: z.number().optional(),
  sidePaneOpen: z.boolean().optional(),
  sidePaneTab: z.enum(["files", "changes"]).optional(),
  sidePaneSize: z.number().optional(),
});

// Zustand store managing resizable left sidebar width/visibility and persisted right sibling workspace side-pane state.
export const useLayoutStore = create<LayoutStoreState>()(
  persist(
    (set, get) => ({
      sidebarOpen: true,
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      sidePaneOpen: false,
      sidePaneTab: "files",
      sidePaneSize: DEFAULT_SIDE_PANE_SIZE,

      // Toggles left sidebar visibility while preserving current search state.
      toggleSidebar: () =>
        set((state) => ({ sidebarOpen: !state.sidebarOpen })),

      // Explicitly sets left sidebar visibility.
      setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),

      // Persists a clamped left sidebar pixel width within [264px, 50% viewport].
      setSidebarWidth: (width, viewportWidth) =>
        set({ sidebarWidth: clampSidebarWidth(width, viewportWidth) }),

      // Adjusts left sidebar width by a keyboard delta step within [264px, 50% viewport].
      stepSidebarWidth: (deltaPx, viewportWidth) =>
        set((state) => ({
          sidebarWidth: clampSidebarWidth(
            state.sidebarWidth + deltaPx,
            viewportWidth,
          ),
        })),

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

      // Applies narrow-window auto-collapse in priority order (right side pane first, then left sidebar).
      applyNarrowViewportCollapse: (viewportWidth) => {
        const state = get();
        const decision = evaluateNarrowViewportCollapse({
          viewportWidth,
          sidebarOpen: state.sidebarOpen,
          sidebarWidth: state.sidebarWidth,
          sidePaneOpen: state.sidePaneOpen,
          sidePaneSize: state.sidePaneSize,
        });
        if (!decision.collapseSidePane && !decision.collapseSidebar) return;
        set({
          ...(decision.collapseSidePane ? { sidePaneOpen: false } : {}),
          ...(decision.collapseSidebar ? { sidebarOpen: false } : {}),
        });
      },
    }),
    {
      name: LAYOUT_STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state) => ({
        sidebarWidth: state.sidebarWidth,
        sidePaneOpen: state.sidePaneOpen,
        sidePaneTab: state.sidePaneTab,
        sidePaneSize: state.sidePaneSize,
      }),
      merge: (persisted, current) => {
        const parsed = PersistedLayoutStateSchema.safeParse(persisted);
        if (!parsed.success) return current;
        return {
          ...current,
          sidebarWidth:
            parsed.data.sidebarWidth !== undefined
              ? clampSidebarWidth(parsed.data.sidebarWidth)
              : current.sidebarWidth,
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
