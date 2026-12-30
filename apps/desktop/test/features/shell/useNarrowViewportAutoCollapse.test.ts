/**
 * Regression tests for `applyVisibleViewportCollapse`: verifies that minimizing/hiding the desktop
 * window (including Windows iconic non-zero minimized bounds and 0x0 viewports) preserves the
 * user's left sidebar and side-pane state, while intentional narrow resizes still auto-collapse.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import { applyVisibleViewportCollapse } from "@/features/shell/useNarrowViewportAutoCollapse";
import {
  DEFAULT_SIDE_PANE_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  useLayoutStore,
} from "@/state";

const originalDocument = globalThis.document;
let restoreBridge: (() => void) | null = null;

// Updates the global viewport dimensions and document visibility flag for a test scenario.
function setViewport(width: number, height: number, hidden = false): void {
  Object.defineProperty(globalThis.window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(globalThis.window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { hidden },
  });
}

afterEach(() => {
  restoreBridge?.();
  restoreBridge = null;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: originalDocument,
  });
  useLayoutStore.setState({
    sidebarOpen: true,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    sidePaneOpen: false,
    sidePaneSize: DEFAULT_SIDE_PANE_SIZE,
    sidePaneFullView: false,
    fullViewSurface: "side-pane",
  });
});

describe("useNarrowViewportAutoCollapse minimize and visibility guards", () => {
  test("preserves expanded sidebar and custom width when minimized to iconic Windows bounds and restored", async () => {
    const fake = installFakeTauriBridge({ isTauri: true });
    restoreBridge = fake.restore;
    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 340,
      sidePaneOpen: true,
      sidePaneSize: 44,
    });

    // Simulate Windows WebView2 minimize: iconic 160x28 bounds with native window minimized.
    fake.setMinimized(true);
    setViewport(160, 28, false);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );

    expect(useLayoutStore.getState().sidebarOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidebarWidth).toBe(340);

    // Restore window to normal desktop size: user's expanded state and custom width remain intact.
    fake.setMinimized(false);
    setViewport(1400, 800, false);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );

    expect(useLayoutStore.getState().sidebarOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidebarWidth).toBe(340);
  });

  test("preserves collapsed sidebar state across minimize and restore", async () => {
    const fake = installFakeTauriBridge({ isTauri: true });
    restoreBridge = fake.restore;
    useLayoutStore.setState({
      sidebarOpen: false,
      sidebarWidth: 300,
    });

    fake.setMinimized(true);
    setViewport(0, 0, true);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);

    fake.setMinimized(false);
    setViewport(1200, 800, false);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
  });

  test("skips auto-collapse when document is hidden or viewport has zero size", async () => {
    const fake = installFakeTauriBridge({ isTauri: true });
    restoreBridge = fake.restore;
    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 320,
      sidePaneOpen: true,
    });

    setViewport(600, 480, true);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);

    setViewport(0, 0, false);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
  });

  test("still auto-collapses panes on intentional narrow resize of a visible non-minimized window", async () => {
    const fake = installFakeTauriBridge({ isTauri: true });
    restoreBridge = fake.restore;
    fake.setMinimized(false);
    useLayoutStore.setState({
      sidebarOpen: true,
      sidebarWidth: 264,
      sidePaneOpen: true,
      sidePaneSize: 44,
    });

    setViewport(600, 480, false);
    await applyVisibleViewportCollapse(
      useLayoutStore.getState().applyNarrowViewportCollapse,
    );

    expect(useLayoutStore.getState().sidePaneOpen).toBe(false);
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
  });
});
