/**
 * Dedicated Zustand store owning sidebar width/visibility, right sibling side-pane layout state,
 * WebView `localStorage` persistence, and desktop responsive pane-sizing/auto-collapse contracts.
 */

import { type HostPlatform, MAX_OPEN_SUBAGENT_TABS } from "@pamu/contracts";
import { clamp } from "es-toolkit";
import { z } from "zod";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { ShellView } from "./navigationStore";

export type BuiltinSidePaneTab = "files" | "changes";
export type SidePaneTab = BuiltinSidePaneTab;

export interface SubagentSidePaneTab {
  /** Stable tab key (`subagent:<threadId>:<subagentId>`). */
  tabId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  subagentId: string;
  nativeSubagentId: string;
  title: string;
  /** Optional subagent role matching timeline avatar identity hashing. */
  role?: string | null;
  lastAccessedAt: number;
}

export interface OpenSubagentTabInput {
  threadId: string;
  turnId: string;
  itemId: string;
  subagentId: string;
  nativeSubagentId: string;
  title: string;
  role?: string | null;
}

// Builds the deterministic side-pane tab identifier for one read-only subagent detail tab.
export function buildSubagentTabId(
  threadId: string,
  subagentId: string,
): string {
  return `subagent:${threadId}:${subagentId}`;
}

export { MAX_OPEN_SUBAGENT_TABS };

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
  resizeHandleSize: 4,
  narrowViewportWidth: 800,
  narrowViewportHeight: 560,
} as const;

const LAYOUT_STORAGE_KEY = "pamu.sidePaneState.v1";

export interface LayoutStoreState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidePaneOpen: boolean;
  sidePaneTab: SidePaneTab;
  /** Currently active tab ID in the side pane (`files`, `changes`, or `subagent:<threadId>:<subagentId>`). */
  activeSidePaneTabId: string;
  /** Dynamic closable read-only subagent tabs capped at `MAX_OPEN_SUBAGENT_TABS` (LRU eviction). */
  subagentTabs: SubagentSidePaneTab[];
  sidePaneSize: number;
  sidebarResizing: boolean;
  sidePaneResizing: boolean;
  windowMaximized: boolean;
  setSidebarResizing: (resizing: boolean) => void;
  setSidePaneResizing: (resizing: boolean) => void;
  setWindowMaximized: (maximized: boolean) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number, viewportWidth?: number) => void;
  stepSidebarWidth: (deltaPx: number, viewportWidth?: number) => void;
  toggleSidePane: () => void;
  setSidePaneOpen: (open: boolean) => void;
  setSidePaneTab: (tab: SidePaneTab) => void;
  setActiveSidePaneTabId: (tabId: string) => void;
  openSidePaneTab: (tab: SidePaneTab) => void;
  openSubagentTab: (input: OpenSubagentTabInput) => string;
  closeSubagentTab: (tabId: string) => void;
  pruneSubagentTabsForThread: (activeThreadId: string | null) => void;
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
  sidebarOpen: z.boolean().optional(),
  sidebarWidth: z.number().optional(),
  sidePaneOpen: z.boolean().optional(),
  sidePaneTab: z.enum(["files", "changes"]).optional(),
  sidePaneSize: z.number().optional(),
});

// Zustand store managing resizable left sidebar width/visibility and persisted right sibling workspace side-pane state.
let subagentTabAccessSeq = 0;

// Activates either a built-in side-pane tab or an existing open subagent tab with updated LRU timestamp.
function activateSidePaneTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (tabId === "files" || tabId === "changes") {
    return { sidePaneTab: tabId, activeSidePaneTabId: tabId };
  }
  const exists = state.subagentTabs.some((tab) => tab.tabId === tabId);
  if (!exists) return state;
  subagentTabAccessSeq += 1;
  return {
    activeSidePaneTabId: tabId,
    subagentTabs: state.subagentTabs.map((tab) =>
      tab.tabId === tabId
        ? { ...tab, lastAccessedAt: subagentTabAccessSeq }
        : tab,
    ),
  };
}

// Upserts a subagent side-pane tab while enforcing the 8-tab LRU cap, preferring non-active victims.
function upsertSubagentTabPatch(
  state: LayoutStoreState,
  input: OpenSubagentTabInput,
  tabId: string,
  accessSeq: number,
): Partial<LayoutStoreState> {
  const existingIndex = state.subagentTabs.findIndex(
    (tab) => tab.tabId === tabId,
  );
  if (existingIndex >= 0) {
    const updated = state.subagentTabs.map((tab, index) =>
      index === existingIndex
        ? {
            ...tab,
            turnId: input.turnId,
            itemId: input.itemId,
            title: input.title,
            ...(input.role !== undefined ? { role: input.role } : {}),
            lastAccessedAt: accessSeq,
          }
        : tab,
    );
    return {
      sidePaneOpen: true,
      activeSidePaneTabId: tabId,
      subagentTabs: updated,
    };
  }

  let nextTabs = [...state.subagentTabs];
  while (nextTabs.length >= MAX_OPEN_SUBAGENT_TABS) {
    // Evict the least-recently-accessed non-active tab first.
    let victimIndex = -1;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < nextTabs.length; idx += 1) {
      const candidate = nextTabs[idx];
      if (!candidate) continue;
      if (
        candidate.tabId !== state.activeSidePaneTabId &&
        candidate.lastAccessedAt < oldestAccess
      ) {
        oldestAccess = candidate.lastAccessedAt;
        victimIndex = idx;
      }
    }
    if (victimIndex === -1) {
      victimIndex = 0;
    }
    nextTabs.splice(victimIndex, 1);
  }

  nextTabs = [
    ...nextTabs,
    {
      tabId,
      threadId: input.threadId,
      turnId: input.turnId,
      itemId: input.itemId,
      subagentId: input.subagentId,
      nativeSubagentId: input.nativeSubagentId,
      title: input.title,
      ...(input.role !== undefined ? { role: input.role } : {}),
      lastAccessedAt: accessSeq,
    },
  ];

  return {
    sidePaneOpen: true,
    activeSidePaneTabId: tabId,
    subagentTabs: nextTabs,
  };
}

// Removes one open subagent tab and resolves fallback active tab selection cleanly.
function closeSubagentTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  const closingIndex = state.subagentTabs.findIndex(
    (tab) => tab.tabId === tabId,
  );
  if (closingIndex === -1) return state;
  const nextTabs = state.subagentTabs.filter((tab) => tab.tabId !== tabId);
  if (state.activeSidePaneTabId !== tabId) {
    return { subagentTabs: nextTabs };
  }
  const neighbor = nextTabs[closingIndex] ?? nextTabs[closingIndex - 1] ?? null;
  return {
    subagentTabs: nextTabs,
    activeSidePaneTabId: neighbor ? neighbor.tabId : state.sidePaneTab,
  };
}

// Filters out subagent tabs belonging to inactive threads and reconciles the active tab ID.
function pruneSubagentTabsPatch(
  state: LayoutStoreState,
  activeThreadId: string | null,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (state.subagentTabs.length === 0) return state;
  const nextTabs = activeThreadId
    ? state.subagentTabs.filter((tab) => tab.threadId === activeThreadId)
    : [];
  if (nextTabs.length === state.subagentTabs.length) return state;
  const activeStillPresent =
    state.activeSidePaneTabId === "files" ||
    state.activeSidePaneTabId === "changes" ||
    nextTabs.some((tab) => tab.tabId === state.activeSidePaneTabId);
  return {
    subagentTabs: nextTabs,
    activeSidePaneTabId: activeStillPresent
      ? state.activeSidePaneTabId
      : state.sidePaneTab,
  };
}

export const useLayoutStore = create<LayoutStoreState>()(
  persist(
    (set, get) => ({
      sidebarOpen: true,
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      sidePaneOpen: false,
      sidePaneTab: "files",
      activeSidePaneTabId: "files",
      subagentTabs: [],
      sidePaneSize: DEFAULT_SIDE_PANE_SIZE,
      sidebarResizing: false,
      sidePaneResizing: false,
      windowMaximized: false,

      // Tracks transient left-sidebar pointer drag state so downstream canvases throttle reflows.
      setSidebarResizing: (sidebarResizing) => set({ sidebarResizing }),

      // Tracks transient right side-pane drag/animation state so downstream canvases throttle reflows.
      setSidePaneResizing: (sidePaneResizing) => set({ sidePaneResizing }),

      // Tracks transient native window maximize state across TitleBar/WorkspaceSidePane remounts.
      setWindowMaximized: (windowMaximized) => set({ windowMaximized }),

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
      setSidePaneTab: (sidePaneTab) =>
        set({ sidePaneTab, activeSidePaneTabId: sidePaneTab }),

      // Switches the active side-pane tab across built-in (`files`/`changes`) and open subagent tabs.
      setActiveSidePaneTabId: (tabId) =>
        set((state) => activateSidePaneTabPatch(state, tabId)),

      // Opens the right sibling side pane directly on a target built-in tab and persists both flags.
      openSidePaneTab: (sidePaneTab) =>
        set({
          sidePaneOpen: true,
          sidePaneTab,
          activeSidePaneTabId: sidePaneTab,
        }),

      // Opens or focuses a read-only subagent detail tab, enforcing the 8-tab LRU cap.
      openSubagentTab: (input) => {
        const tabId = buildSubagentTabId(input.threadId, input.subagentId);
        subagentTabAccessSeq += 1;
        const accessSeq = subagentTabAccessSeq;
        set((state) => upsertSubagentTabPatch(state, input, tabId, accessSeq));
        return tabId;
      },

      // Closes one read-only subagent detail tab and falls back cleanly to a neighbor or built-in tab.
      closeSubagentTab: (tabId) =>
        set((state) => closeSubagentTabPatch(state, tabId)),

      // Removes stale subagent tabs belonging to threads other than `activeThreadId`.
      pruneSubagentTabsForThread: (activeThreadId) =>
        set((state) => pruneSubagentTabsPatch(state, activeThreadId)),

      // Persists a clamped right sibling side-pane percentage width after user drag resizing.
      setSidePaneSize: (size) => set({ sidePaneSize: clampSidePaneSize(size) }),

      // Applies narrow-window auto-collapse in priority order (side pane first, then sidebar) and clamps sidebar width.
      applyNarrowViewportCollapse: (viewportWidth) => {
        const state = get();
        const clampedSidebarWidth = clampSidebarWidth(
          state.sidebarWidth,
          viewportWidth,
        );
        const decision = evaluateNarrowViewportCollapse({
          viewportWidth,
          sidebarOpen: state.sidebarOpen,
          sidebarWidth: clampedSidebarWidth,
          sidePaneOpen: state.sidePaneOpen,
          sidePaneSize: state.sidePaneSize,
        });
        const widthChanged = clampedSidebarWidth !== state.sidebarWidth;
        if (
          !decision.collapseSidePane &&
          !decision.collapseSidebar &&
          !widthChanged
        ) {
          return;
        }
        set({
          ...(widthChanged ? { sidebarWidth: clampedSidebarWidth } : {}),
          ...(decision.collapseSidePane ? { sidePaneOpen: false } : {}),
          ...(decision.collapseSidebar ? { sidebarOpen: false } : {}),
        });
      },
    }),
    {
      name: LAYOUT_STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state) => ({
        sidebarOpen: state.sidebarOpen,
        sidebarWidth: state.sidebarWidth,
        sidePaneOpen: state.sidePaneOpen,
        sidePaneTab: state.sidePaneTab,
        sidePaneSize: state.sidePaneSize,
      }),
      merge: (persisted, current) => {
        const parsed = PersistedLayoutStateSchema.safeParse(persisted);
        if (!parsed.success) return current;
        const viewportWidth =
          typeof window !== "undefined" ? window.innerWidth : undefined;
        return {
          ...current,
          sidebarOpen: parsed.data.sidebarOpen ?? current.sidebarOpen,
          sidebarWidth:
            parsed.data.sidebarWidth !== undefined
              ? clampSidebarWidth(parsed.data.sidebarWidth, viewportWidth)
              : current.sidebarWidth,
          sidePaneOpen: parsed.data.sidePaneOpen ?? current.sidePaneOpen,
          sidePaneTab: parsed.data.sidePaneTab ?? current.sidePaneTab,
          activeSidePaneTabId:
            parsed.data.sidePaneTab ?? current.activeSidePaneTabId,
          sidePaneSize:
            parsed.data.sidePaneSize !== undefined
              ? clampSidePaneSize(parsed.data.sidePaneSize)
              : current.sidePaneSize,
        };
      },
    },
  ),
);
