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
import {
  type BrowserSidePaneTab,
  buildFileSidePaneTabId,
  buildSubagentDirectoryTabId,
  buildSubagentTabId,
  createDynamicSidePaneTabActions,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  type FullViewSurface,
  MAX_OPEN_FILE_TABS,
  NEW_TAB_SIDE_PANE_ID,
  type OpenBrowserTabInput,
  type OpenDiffTabInput,
  type OpenFileTabInput,
  type OpenSideChatTabInput,
  type OpenSubagentTabInput,
  type RecentClosedSidePaneTab,
  type SideChatSidePaneTab,
  type SubagentSidePaneTab,
} from "./side-pane";

export type BuiltinSidePaneTab = "files" | "changes";
export type SidePaneTab = BuiltinSidePaneTab;
export {
  type BrowserSidePaneTab,
  buildFileSidePaneTabId,
  buildSubagentDirectoryTabId,
  buildSubagentTabId,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  MAX_OPEN_FILE_TABS,
  NEW_TAB_SIDE_PANE_ID,
  type OpenSideChatTabInput,
  type OpenSubagentTabInput,
  type RecentClosedSidePaneTab,
  type SideChatSidePaneTab,
  type SubagentSidePaneTab,
};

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
  settingsCompactRailBreakpoint: 1120,
  resizeHandleSize: 4,
  narrowViewportWidth: 800,
  narrowViewportHeight: 560,
} as const;

/** Media query matching viewports where the Settings sidebar auto-collapses to the 68px icon rail. */
export const SETTINGS_COMPACT_RAIL_QUERY = `(max-width: ${WORKSPACE_LAYOUT_CONSTRAINTS.settingsCompactRailBreakpoint - 1}px)`;

// Reads whether the current viewport matches the compact Settings icon-rail breakpoint.
export function isSettingsViewportCompact(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(SETTINGS_COMPACT_RAIL_QUERY).matches;
}

// Resolves effective Settings icon-rail state, letting a manual toggle override the responsive default.
export function resolveSettingsSidebarCompact(
  override: boolean | null,
  viewportCompact: boolean,
): boolean {
  return override ?? viewportCompact;
}

const LAYOUT_STORAGE_KEY = "pamu.sidePaneState.v1";

export interface LayoutStoreState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidePaneOpen: boolean;
  /** Currently active tab ID in the side pane (`new-tab`, `files`, `changes`, or dynamic tab ID). */
  activeSidePaneTabId: string;
  /** Unified open tab ordering across built-in and dynamic side-pane tabs. */
  sidePaneTabOrder: string[];
  /** File tab IDs holding unsaved edits or active saves, exempt from LRU eviction. */
  protectedFileTabIds: Record<string, true>;
  /** Dynamic closable top-level file preview tabs capped at `MAX_OPEN_FILE_TABS` (LRU eviction). */
  fileTabs: FileSidePaneTab[];
  /** Dynamic closable checkpoint diff review tabs capped at `MAX_OPEN_DIFF_TABS` (LRU eviction). */
  diffTabs: DiffSidePaneTab[];
  /** Bounded recently closed tab snapshots enabling quick restoration from the overview popover. */
  recentClosedTabs: RecentClosedSidePaneTab[];
  /** Dynamic closable read-only subagent tabs capped at `MAX_OPEN_SUBAGENT_TABS` (LRU eviction). */
  subagentTabs: SubagentSidePaneTab[];
  /** Dynamic closable read-only side-chat tabs capped at `MAX_OPEN_SIDE_CHAT_TABS` (LRU eviction). */
  sideChatTabs: SideChatSidePaneTab[];
  /** Dynamic closable built-in browser preview tabs capped at `MAX_OPEN_BROWSER_TABS` (LRU eviction). */
  browserTabs: BrowserSidePaneTab[];
  /** Optional open subagent directory tab owned by the active thread. */
  subagentDirectoryThreadId: string | null;
  /** Opening timestamps for built-in (`files`, `changes`, `subagent-dir`) tabs currently open. */
  builtinTabOpenedAt: Partial<
    Record<"files" | "changes" | "subagent-dir", number>
  >;
  sidePaneSize: number;
  sidePaneFullView: boolean;
  fullViewSurface: FullViewSurface;
  sidebarResizing: boolean;
  sidePaneResizing: boolean;
  settingsSidebarCompactOverride: boolean | null;
  windowMaximized: boolean;
  setSidebarResizing: (resizing: boolean) => void;
  setSidePaneResizing: (resizing: boolean) => void;
  setSettingsSidebarCompactOverride: (override: boolean | null) => void;
  toggleSettingsSidebarCompact: (viewportCompact?: boolean) => void;
  setWindowMaximized: (maximized: boolean) => void;
  toggleSidebar: () => void;
  toggleSidebarForView: (activeView: ShellView) => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number, viewportWidth?: number) => void;
  stepSidebarWidth: (deltaPx: number, viewportWidth?: number) => void;
  toggleSidePane: () => void;
  setSidePaneOpen: (open: boolean) => void;
  setActiveSidePaneTabId: (tabId: string) => void;
  openNewTabLauncher: () => void;
  openSidePaneTab: (tab: SidePaneTab) => void;
  setProtectedFileTabIds: (tabIds: readonly string[]) => void;
  openFileTab: (input: OpenFileTabInput) => string | null;
  closeFileTab: (tabId: string, options?: { recordClosed?: boolean }) => void;
  retargetFileTabs: (rootKey: string, fromPath: string, toPath: string) => void;
  closeFileTabsForPath: (rootKey: string, targetPath: string) => void;
  openDiffTab: (input: OpenDiffTabInput) => string;
  closeDiffTab: (tabId: string) => void;
  openSubagentTab: (input: OpenSubagentTabInput) => string;
  closeSubagentTab: (tabId: string) => void;
  openSideChatTab: (input: OpenSideChatTabInput) => string;
  bindSideChatTabThread: (
    tabId: string,
    childThreadId: string,
    title?: string,
  ) => void;
  updateSideChatTabTitle: (tabId: string, title: string) => void;
  closeSideChatTab: (tabId: string) => void;
  openBrowserTab: (input?: OpenBrowserTabInput) => string;
  updateBrowserTabState: (
    tabId: string,
    patch: Partial<
      Pick<
        BrowserSidePaneTab,
        | "url"
        | "title"
        | "isLoading"
        | "canGoBack"
        | "canGoForward"
        | "navigationSeq"
        | "sourceFile"
      >
    >,
  ) => void;
  closeBrowserTab: (tabId: string) => void;
  openSubagentDirectoryTab: (threadId: string) => string;
  closeSubagentDirectoryTab: () => void;
  closeSidePaneTab: (tabId: string) => void;
  closeOtherSidePaneTabs: (tabId: string) => void;
  closeAllSidePaneTabs: () => void;
  reopenClosedSidePaneTab: (
    closedId: string,
  ) => "reopened" | "limit_reached" | "missing";
  closeTabsForThread: (threadId: string) => SideChatSidePaneTab[];
  pruneDynamicTabsForThread: (activeThreadId: string | null) => void;
  setSidePaneSize: (size: number) => void;
  toggleSidePaneFullView: () => void;
  setSidePaneFullView: (fullView: boolean) => void;
  setFullViewSurface: (surface: FullViewSurface) => void;
  applyNarrowViewportCollapse: (
    viewportWidth: number,
    viewportHeight?: number,
  ) => void;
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

// Returns whether viewport dimensions represent a real, non-zero visible window suitable for responsive collapse.
function isValidCollapseViewport(
  viewportWidth: number,
  viewportHeight?: number,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return false;
  if (
    viewportHeight !== undefined &&
    (!Number.isFinite(viewportHeight) || viewportHeight <= 0)
  ) {
    return false;
  }
  return true;
}

// Evaluates sequential narrow-window auto-collapse: close side pane if main < 480px, then sidebar if still < 360px.
export function evaluateNarrowViewportCollapse(params: {
  viewportWidth: number;
  viewportHeight?: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidePaneOpen: boolean;
  sidePaneSize: number;
}): NarrowCollapseDecision {
  const {
    viewportWidth,
    viewportHeight,
    sidebarOpen,
    sidebarWidth,
    sidePaneOpen,
  } = params;
  if (!isValidCollapseViewport(viewportWidth, viewportHeight)) {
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
  sidePaneSize: z.number().optional(),
});

// Resolves the active tab ID when opening the side pane (launcher if empty, else existing or last tab).
function resolveActiveOnOpen(state: LayoutStoreState): string {
  if (state.sidePaneTabOrder.length === 0) return NEW_TAB_SIDE_PANE_ID;
  const hasActive =
    state.activeSidePaneTabId === NEW_TAB_SIDE_PANE_ID ||
    state.sidePaneTabOrder.includes(state.activeSidePaneTabId);
  return hasActive
    ? state.activeSidePaneTabId
    : state.sidePaneTabOrder[state.sidePaneTabOrder.length - 1];
}

// Builds side-pane visibility, built-in tab activation, and Full View surface actions.
function createSidePaneVisibilityActions(
  set: (
    partial:
      | Partial<LayoutStoreState>
      | ((state: LayoutStoreState) => Partial<LayoutStoreState>),
  ) => void,
) {
  return {
    toggleSidePane: () =>
      set((state) =>
        state.sidePaneOpen
          ? {
              sidePaneOpen: false,
              sidePaneFullView: false,
              fullViewSurface: "side-pane",
            }
          : {
              sidePaneOpen: true,
              activeSidePaneTabId: resolveActiveOnOpen(state),
            },
      ),
    setSidePaneOpen: (sidePaneOpen: boolean) =>
      set((state) =>
        sidePaneOpen
          ? {
              sidePaneOpen: true,
              activeSidePaneTabId: resolveActiveOnOpen(state),
            }
          : {
              sidePaneOpen: false,
              sidePaneFullView: false,
              fullViewSurface: "side-pane",
            },
      ),
    openSidePaneTab: (sidePaneTab: SidePaneTab) =>
      set((state) => {
        const alreadyOpen = state.sidePaneTabOrder.includes(sidePaneTab);
        return {
          sidePaneOpen: true,
          activeSidePaneTabId: sidePaneTab,
          fullViewSurface: "side-pane",
          sidePaneTabOrder: alreadyOpen
            ? state.sidePaneTabOrder
            : [...state.sidePaneTabOrder, sidePaneTab],
          ...(!alreadyOpen
            ? {
                builtinTabOpenedAt: {
                  ...state.builtinTabOpenedAt,
                  [sidePaneTab]: Date.now(),
                },
              }
            : {}),
        };
      }),
    toggleSidePaneFullView: () =>
      set((state) =>
        state.sidePaneFullView
          ? { sidePaneFullView: false, fullViewSurface: "side-pane" }
          : {
              sidePaneOpen: true,
              sidePaneFullView: true,
              fullViewSurface: "side-pane",
            },
      ),
    setSidePaneFullView: (sidePaneFullView: boolean) =>
      set({
        sidePaneFullView,
        fullViewSurface: "side-pane",
        ...(sidePaneFullView ? { sidePaneOpen: true } : {}),
      }),
    setFullViewSurface: (fullViewSurface: FullViewSurface) =>
      set({ fullViewSurface }),
  };
}

export const useLayoutStore = create<LayoutStoreState>()(
  persist(
    (set, get) => ({
      sidebarOpen: true,
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      sidePaneOpen: false,
      activeSidePaneTabId: NEW_TAB_SIDE_PANE_ID,
      sidePaneTabOrder: [],
      protectedFileTabIds: {},
      fileTabs: [],
      diffTabs: [],
      recentClosedTabs: [],
      subagentTabs: [],
      sideChatTabs: [],
      browserTabs: [],
      subagentDirectoryThreadId: null,
      builtinTabOpenedAt: {},
      sidePaneSize: DEFAULT_SIDE_PANE_SIZE,
      sidePaneFullView: false,
      fullViewSurface: "side-pane",
      sidebarResizing: false,
      sidePaneResizing: false,
      settingsSidebarCompactOverride: null,
      windowMaximized: false,

      // Tracks transient left-sidebar pointer drag state so downstream canvases throttle reflows.
      setSidebarResizing: (sidebarResizing) => set({ sidebarResizing }),

      // Tracks transient right side-pane drag/animation state so downstream canvases throttle reflows.
      setSidePaneResizing: (sidePaneResizing) => set({ sidePaneResizing }),

      // Sets or clears the temporary manual override for the Settings icon-rail compact mode.
      setSettingsSidebarCompactOverride: (settingsSidebarCompactOverride) =>
        set({ settingsSidebarCompactOverride }),

      // Toggles Settings sidebar between expanded rail and 68px icon rail until the breakpoint crosses.
      toggleSettingsSidebarCompact: (viewportCompact) =>
        set((state) => {
          const current = resolveSettingsSidebarCompact(
            state.settingsSidebarCompactOverride,
            viewportCompact ?? isSettingsViewportCompact(),
          );
          return { settingsSidebarCompactOverride: !current };
        }),

      // Tracks transient native window maximize state across TitleBar/WorkspaceSidePane remounts.
      setWindowMaximized: (windowMaximized) => set({ windowMaximized }),

      // Toggles left sidebar visibility while preserving current search state.
      toggleSidebar: () =>
        set((state) => ({ sidebarOpen: !state.sidebarOpen })),

      // Toggles Settings compact rail when in Settings view, or left sidebar visibility elsewhere.
      toggleSidebarForView: (activeView) => {
        if (activeView === "settings") {
          get().toggleSettingsSidebarCompact();
          return;
        }
        get().toggleSidebar();
      },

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

      // Tracks file tabs holding unsaved edits or active saves so LRU eviction never discards them.
      setProtectedFileTabIds: (tabIds) =>
        set((state) => {
          const prev = state.protectedFileTabIds;
          const prevKeys = Object.keys(prev);
          if (
            prevKeys.length === tabIds.length &&
            tabIds.every((id) => prev[id])
          ) {
            return state;
          }
          const next: Record<string, true> = {};
          for (const id of tabIds) next[id] = true;
          return { protectedFileTabIds: next };
        }),

      ...createSidePaneVisibilityActions(set),
      ...createDynamicSidePaneTabActions(set),

      // Persists a clamped right sibling side-pane percentage width after user drag resizing.
      setSidePaneSize: (size) => set({ sidePaneSize: clampSidePaneSize(size) }),

      // Applies narrow-window auto-collapse in priority order (side pane first, then sidebar) and clamps sidebar width.
      applyNarrowViewportCollapse: (viewportWidth, viewportHeight) => {
        if (!isValidCollapseViewport(viewportWidth, viewportHeight)) {
          return;
        }
        const state = get();
        const clampedSidebarWidth = clampSidebarWidth(
          state.sidebarWidth,
          viewportWidth,
        );
        const decision = evaluateNarrowViewportCollapse({
          viewportWidth,
          viewportHeight,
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
          ...(decision.collapseSidePane
            ? {
                sidePaneOpen: false,
                sidePaneFullView: false,
                fullViewSurface: "side-pane",
              }
            : {}),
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
          activeSidePaneTabId:
            current.sidePaneTabOrder.length === 0
              ? NEW_TAB_SIDE_PANE_ID
              : current.activeSidePaneTabId,
          sidePaneSize:
            parsed.data.sidePaneSize !== undefined
              ? clampSidePaneSize(parsed.data.sidePaneSize)
              : current.sidePaneSize,
        };
      },
    },
  ),
);
