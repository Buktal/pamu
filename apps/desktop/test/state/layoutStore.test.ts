/**
 * Unit tests for desktop shell layout store contracts:
 * platform chrome geometry, resizable sidebar bounds/keyboard stepping/persistence,
 * and sequential narrow-viewport auto-collapse (`<480px` side pane first, then `<360px` sidebar).
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  clampSidebarWidth,
  DEFAULT_SIDE_PANE_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  evaluateNarrowViewportCollapse,
  MIN_SIDEBAR_WIDTH,
  resolveMaxSidebarWidth,
  resolvePlatformShellChrome,
  SIDEBAR_KEYBOARD_STEP,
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

    // Store action updates flags sequentially and clears Full View on side-pane collapse.
    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 264,
      sidePaneOpen: true,
      sidePaneSize: 44,
      sidePaneFullView: true,
      fullViewSurface: "conversation",
    });
    useLayoutStore.getState().applyNarrowViewportCollapse(960);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(false);
    expect(useLayoutStore.getState().sidePaneFullView).toBe(false);
    expect(useLayoutStore.getState().fullViewSurface).toBe("side-pane");
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);

    useLayoutStore.getState().applyNarrowViewportCollapse(600);
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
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
});
