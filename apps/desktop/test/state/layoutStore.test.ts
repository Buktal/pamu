/**
 * Unit tests for desktop shell layout store contracts:
 * platform chrome geometry, resizable sidebar bounds/keyboard stepping/persistence,
 * and sequential narrow-viewport auto-collapse (`<480px` side pane first, then `<360px` sidebar).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildFileSidePaneTabId,
  clampSidebarWidth,
  DEFAULT_SIDE_PANE_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  evaluateNarrowViewportCollapse,
  MAX_OPEN_FILE_TABS,
  MAX_PERSISTED_COLLAPSED_WORKSPACES,
  MIN_SIDEBAR_WIDTH,
  resolveMaxSidebarWidth,
  resolvePlatformShellChrome,
  SIDEBAR_KEYBOARD_STEP,
  UNMATCHED_THREADS_GROUP_ID,
  useLayoutStore,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "@/state";

afterEach(() => {
  useLayoutStore.setState({
    sidebarOpen: true,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    sidePaneOpen: false,
    sidePaneSize: DEFAULT_SIDE_PANE_SIZE,
    sidePaneFullView: false,
    fullViewSurface: "side-pane",
    collapsedWorkspaceIds: {},
    lastAutoExpandedThreadId: null,
  });
});

describe("layoutStore shell geometry and responsive collapse", () => {
  test("resolves platform-specific canvas radius and outer inset", () => {
    expect(resolvePlatformShellChrome("windows")).toEqual({
      sheetRadiusClass: "rounded-md",
      outerPaddingClass: "p-1.5",
      collapsedEdgePx: 6,
    });
    expect(resolvePlatformShellChrome("macos")).toEqual({
      sheetRadiusClass: "rounded-xl",
      outerPaddingClass: "p-1",
      collapsedEdgePx: 4,
    });
    expect(resolvePlatformShellChrome("linux")).toEqual({
      sheetRadiusClass: "rounded-xl",
      outerPaddingClass: "p-1",
      collapsedEdgePx: 4,
    });
  });

  test("clamps resizable sidebar width to [264px, 50% viewport] and steps by 16px", () => {
    expect(resolveMaxSidebarWidth(1200)).toBe(600);
    expect(resolveMaxSidebarWidth(400)).toBe(MIN_SIDEBAR_WIDTH);

    expect(clampSidebarWidth(100, 1200)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(320.4, 1200)).toBe(320);
    expect(clampSidebarWidth(900, 1200)).toBe(600);
    expect(clampSidebarWidth(Number.NaN, 1200)).toBe(DEFAULT_SIDEBAR_WIDTH);

    useLayoutStore.getState().setSidebarWidth(MIN_SIDEBAR_WIDTH, 1200);
    useLayoutStore.getState().stepSidebarWidth(SIDEBAR_KEYBOARD_STEP, 1200);
    expect(useLayoutStore.getState().sidebarWidth).toBe(
      MIN_SIDEBAR_WIDTH + SIDEBAR_KEYBOARD_STEP,
    );

    useLayoutStore.getState().stepSidebarWidth(-100, 1200);
    expect(useLayoutStore.getState().sidebarWidth).toBe(MIN_SIDEBAR_WIDTH);

    useLayoutStore.getState().setSidebarWidth(1000, 1200);
    expect(useLayoutStore.getState().sidebarWidth).toBe(600);
  });

  test("auto-collapses right side pane first (<480px main) and left sidebar second (<360px main)", () => {
    // Wide window: main has plenty of room -> neither collapses.
    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 1400,
        sidebarOpen: true,
        sidebarWidth: 264,
        sidePaneOpen: true,
        sidePaneSize: 40,
      }),
    ).toEqual({ collapseSidePane: false, collapseSidebar: false });

    // Medium narrow window: with both open, main < 480px -> collapse side pane only; remaining main >= 360px.
    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 960,
        sidebarOpen: true,
        sidebarWidth: 264,
        sidePaneOpen: true,
        sidePaneSize: 44,
      }),
    ).toEqual({ collapseSidePane: true, collapseSidebar: false });

    // Tight window: even after collapsing side pane, main < 360px -> collapse both.
    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 600,
        sidebarOpen: true,
        sidebarWidth: 264,
        sidePaneOpen: true,
        sidePaneSize: 44,
      }),
    ).toEqual({ collapseSidePane: true, collapseSidebar: true });

    // Store action updates flags sequentially in split view (sidePaneFullView: false).
    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 264,
      sidePaneOpen: true,
      sidePaneSize: 44,
      sidePaneFullView: false,
      fullViewSurface: "side-pane",
    });
    useLayoutStore.getState().applyNarrowViewportCollapse(960);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(false);
    expect(useLayoutStore.getState().sidePaneFullView).toBe(false);
    expect(useLayoutStore.getState().fullViewSurface).toBe("side-pane");
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);

    useLayoutStore.getState().applyNarrowViewportCollapse(600);
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
  });

  test("preserves Full View right side pane on narrow viewports and collapses only the left sidebar against full stage width", () => {
    // At 960px with Full View on: stageWidth = 960 - 264 - 12 = 684 >= 360 -> keep both open.
    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 960,
        sidebarOpen: true,
        sidebarWidth: 264,
        sidePaneOpen: true,
        sidePaneSize: 44,
        sidePaneFullView: true,
      }),
    ).toEqual({ collapseSidePane: false, collapseSidebar: false });

    // At 600px with Full View on: stageWidth = 600 - 264 - 12 = 324 < 360 -> collapse ONLY left sidebar.
    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 600,
        sidebarOpen: true,
        sidebarWidth: 264,
        sidePaneOpen: true,
        sidePaneSize: 44,
        sidePaneFullView: true,
      }),
    ).toEqual({ collapseSidePane: false, collapseSidebar: true });

    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 264,
      sidePaneOpen: true,
      sidePaneSize: 44,
      sidePaneFullView: true,
      fullViewSurface: "side-pane",
    });
    useLayoutStore.getState().applyNarrowViewportCollapse(960);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneFullView).toBe(true);
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);

    useLayoutStore.getState().applyNarrowViewportCollapse(600);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneFullView).toBe(true);
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
  });

  test("persists collapsed workspace groups with bounded capacity and single-shot active-thread auto-expand", async () => {
    const store = useLayoutStore.getState();
    store.setWorkspaceCollapsed("ws-1", true);
    store.setWorkspaceCollapsed(UNMATCHED_THREADS_GROUP_ID, true);
    expect(useLayoutStore.getState().collapsedWorkspaceIds).toEqual({
      "ws-1": true,
      [UNMATCHED_THREADS_GROUP_ID]: true,
    });

    // Single-shot auto-expand opens ws-1 once when activeThreadId transitions to t-1.
    store.autoExpandWorkspaceForActiveThread("t-1", "ws-1");
    expect(
      useLayoutStore.getState().collapsedWorkspaceIds["ws-1"],
    ).toBeUndefined();
    expect(useLayoutStore.getState().lastAutoExpandedThreadId).toBe("t-1");

    // User manually re-collapses ws-1: repeated calls for the same t-1 (e.g. Settings round-trip) must NOT re-expand it.
    store.toggleWorkspaceCollapsed("ws-1");
    expect(useLayoutStore.getState().collapsedWorkspaceIds["ws-1"]).toBe(true);
    store.autoExpandWorkspaceForActiveThread("t-1", "ws-1");
    expect(useLayoutStore.getState().collapsedWorkspaceIds["ws-1"]).toBe(true);

    // Switching to another thread t-2 in ws-1 DOES expand once.
    store.autoExpandWorkspaceForActiveThread("t-2", "ws-1");
    expect(
      useLayoutStore.getState().collapsedWorkspaceIds["ws-1"],
    ).toBeUndefined();

    // Returning to Home (null) resets single-shot tracking so re-selecting t-2 later expands if collapsed.
    store.setWorkspaceCollapsed("ws-1", true);
    store.autoExpandWorkspaceForActiveThread(null, null);
    store.autoExpandWorkspaceForActiveThread("t-2", "ws-1");
    expect(
      useLayoutStore.getState().collapsedWorkspaceIds["ws-1"],
    ).toBeUndefined();

    // Enforces explicit upper bound on persisted collapsed workspace IDs.
    useLayoutStore.setState({ collapsedWorkspaceIds: {} });
    for (let i = 0; i < MAX_PERSISTED_COLLAPSED_WORKSPACES + 10; i += 1) {
      useLayoutStore.getState().setWorkspaceCollapsed(`ws-bound-${i}`, true);
    }
    const keys = Object.keys(useLayoutStore.getState().collapsedWorkspaceIds);
    expect(keys).toHaveLength(MAX_PERSISTED_COLLAPSED_WORKSPACES);
    expect(keys).not.toContain("ws-bound-0");
    expect(keys).toContain(
      `ws-bound-${MAX_PERSISTED_COLLAPSED_WORKSPACES + 9}`,
    );

    // Persisted slice saves collapsedWorkspaceIds (without transient lastAutoExpandedThreadId) and normalizes on hydrate.
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: fakeStorage, innerWidth: 1280 },
      configurable: true,
      writable: true,
    });
    try {
      useLayoutStore.setState({ collapsedWorkspaceIds: {} });
      useLayoutStore.getState().setWorkspaceCollapsed("ws-persisted", true);
      useLayoutStore
        .getState()
        .autoExpandWorkspaceForActiveThread("t-ephemeral", "ws-other");
      const raw = backing.get("pamu.sidePaneState.v1");
      expect(raw).toBeDefined();
      const saved = z
        .object({ state: z.record(z.string(), z.unknown()) })
        .parse(JSON.parse(raw ?? "{}"));
      expect(saved.state.collapsedWorkspaceIds).toEqual({
        "ws-persisted": true,
      });
      expect(saved.state).not.toHaveProperty("lastAutoExpandedThreadId");

      // Rehydrate oversized persisted map and verify normalization + 256-entry cap.
      const oversized: Record<string, boolean> = { "ws-false": false };
      for (let i = 0; i < MAX_PERSISTED_COLLAPSED_WORKSPACES + 5; i += 1) {
        oversized[`ws-rehydrate-${i}`] = true;
      }
      backing.set(
        "pamu.sidePaneState.v1",
        JSON.stringify({
          state: { collapsedWorkspaceIds: oversized },
          version: 0,
        }),
      );
      await useLayoutStore.persist.rehydrate();
      const hydrated = useLayoutStore.getState().collapsedWorkspaceIds;
      expect(Object.keys(hydrated)).toHaveLength(
        MAX_PERSISTED_COLLAPSED_WORKSPACES,
      );
      expect(hydrated["ws-false"]).toBeUndefined();
      expect(hydrated["ws-rehydrate-0"]).toBeUndefined();
      expect(
        hydrated[`ws-rehydrate-${MAX_PERSISTED_COLLAPSED_WORKSPACES + 4}`],
      ).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  test("aligns resizeHandleSize to 4px and clamps sidebarWidth on viewport shrink", () => {
    expect(WORKSPACE_LAYOUT_CONSTRAINTS.resizeHandleSize).toBe(4);
    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 500,
      sidePaneOpen: false,
      sidePaneSize: 44,
    });
    useLayoutStore.getState().applyNarrowViewportCollapse(800);
    expect(useLayoutStore.getState().sidebarWidth).toBe(400);
  });

  test("ignores zero or non-positive viewport dimensions without collapsing panes or clamping width", () => {
    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 0,
        viewportHeight: 0,
        sidebarOpen: true,
        sidebarWidth: 340,
        sidePaneOpen: true,
        sidePaneSize: 44,
      }),
    ).toEqual({ collapseSidePane: false, collapseSidebar: false });

    expect(
      evaluateNarrowViewportCollapse({
        viewportWidth: 160,
        viewportHeight: 0,
        sidebarOpen: true,
        sidebarWidth: 340,
        sidePaneOpen: true,
        sidePaneSize: 44,
      }),
    ).toEqual({ collapseSidePane: false, collapseSidebar: false });

    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 340,
      sidePaneOpen: true,
      sidePaneSize: 44,
    });

    useLayoutStore.getState().applyNarrowViewportCollapse(0, 0);
    useLayoutStore.getState().applyNarrowViewportCollapse(160, 0);
    useLayoutStore.getState().applyNarrowViewportCollapse(0, 800);

    const state = useLayoutStore.getState();
    expect(state.sidebarOpen).toBe(true);
    expect(state.sidePaneOpen).toBe(true);
    expect(state.sidebarWidth).toBe(340);
  });

  test("round8: protects dirty file tabs from LRU eviction and refuses 17th open/reopen when all slots are dirty", () => {
    const store = useLayoutStore.getState();
    useLayoutStore.setState({
      fileTabs: [],
      sidePaneTabOrder: [],
      recentClosedTabs: [],
      protectedFileTabIds: {},
    });
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_FILE_TABS; i += 1) {
      const opened = store.openFileTab({
        rootKey: "ws-r8",
        workspaceId: "ws-1",
        worktreePath: null,
        relativePath: `f${i}.ts`,
      });
      expect(opened).toBe(buildFileSidePaneTabId("ws-r8", `f${i}.ts`));
      if (opened) ids.push(opened);
    }
    // Protecting the oldest tab forces LRU eviction to skip it and evict the oldest clean tab instead.
    useLayoutStore.getState().setProtectedFileTabIds([ids[0] ?? ""]);
    const nextOpened = useLayoutStore.getState().openFileTab({
      rootKey: "ws-r8",
      workspaceId: "ws-1",
      worktreePath: null,
      relativePath: "extra.ts",
    });
    expect(nextOpened).toBe(buildFileSidePaneTabId("ws-r8", "extra.ts"));
    const afterSkip = useLayoutStore.getState().fileTabs.map((t) => t.tabId);
    expect(afterSkip).toContain(ids[0]);
    expect(afterSkip).not.toContain(ids[1]);

    // Protecting all 16 open tabs refuses opening a 17th tab and refuses reopening without losing recentClosedTabs.
    const allOpen = useLayoutStore.getState().fileTabs.map((t) => t.tabId);
    useLayoutStore.getState().setProtectedFileTabIds(allOpen);
    useLayoutStore.setState({
      recentClosedTabs: [
        {
          closedId: "closed-r8",
          tabId: ids[1] ?? "file:ws-r8:f1.ts",
          kind: "file",
          title: "f1.ts",
          closedAt: 1,
          payload: {
            kind: "file",
            input: {
              rootKey: "ws-r8",
              workspaceId: "ws-1",
              worktreePath: null,
              relativePath: "f1.ts",
            },
          },
        },
      ],
    });
    expect(
      useLayoutStore.getState().openFileTab({
        rootKey: "ws-r8",
        workspaceId: "ws-1",
        worktreePath: null,
        relativePath: "blocked.ts",
      }),
    ).toBeNull();
    expect(useLayoutStore.getState().reopenClosedSidePaneTab("closed-r8")).toBe(
      "limit_reached",
    );
    expect(useLayoutStore.getState().fileTabs).toHaveLength(MAX_OPEN_FILE_TABS);
    expect(
      useLayoutStore
        .getState()
        .recentClosedTabs.some((item) => item.closedId === "closed-r8"),
    ).toBe(true);

    useLayoutStore.setState({
      fileTabs: [],
      sidePaneTabOrder: [],
      recentClosedTabs: [],
      protectedFileTabIds: {},
    });
  });
});
