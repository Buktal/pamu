/**
 * Unit tests for side-pane Full View slot layout stability (`resolveSidePaneCanvasState`)
 * and `useAnimatedResizablePanel` synchronous non-animated snapping vs animated transitions.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PanelImperativeHandle } from "react-resizable-panels";
import { useAnimatedResizablePanel } from "@/components/motion/useAnimatedResizablePanel";
import { resolveSidePaneCanvasState } from "@/features/shell/ShellCanvasLayout";

function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    addEventListener: () => {},
    removeEventListener: () => {},
    appendChild: () => {},
    removeChild: () => {},
    insertBefore: () => {},
  } as unknown as HTMLElement;
}

function AnimatedPanelHarness({
  open,
  animate,
  panel,
  element,
  onAnimatingChange,
}: {
  open: boolean;
  animate: boolean;
  panel: PanelImperativeHandle;
  element: HTMLDivElement;
  onAnimatingChange: (animating: boolean) => void;
}) {
  const result = useAnimatedResizablePanel({
    open,
    expandedSize: "45%",
    orientation: "horizontal",
    animate,
  });
  result.panelRef.current = panel;
  result.elementRef.current = element;
  onAnimatingChange(result.isAnimating);
  return null;
}

describe("resolveSidePaneCanvasState", () => {
  test("keeps split-pane slot expanded and un-animated across Split -> Full View -> Split", () => {
    const splitState = resolveSidePaneCanvasState({
      showRightSidePane: true,
      sidePaneFullView: false,
      prevSidePaneFullView: false,
      fullViewSurface: "side-pane",
      isDraggingSidePaneResize: false,
      suppressSidePaneAnimation: false,
    });
    expect(splitState).toEqual({
      showFullViewOverlay: false,
      showFullViewConversation: false,
      showSidePaneVisible: true,
      keepSidePaneSlotExpanded: true,
      animateSidePaneSlot: true,
    });

    const enterFullView = resolveSidePaneCanvasState({
      showRightSidePane: true,
      sidePaneFullView: true,
      prevSidePaneFullView: false,
      fullViewSurface: "side-pane",
      isDraggingSidePaneResize: false,
      suppressSidePaneAnimation: false,
    });
    expect(enterFullView).toEqual({
      showFullViewOverlay: true,
      showFullViewConversation: false,
      showSidePaneVisible: true,
      keepSidePaneSlotExpanded: true,
      animateSidePaneSlot: false,
    });

    const exitFullView = resolveSidePaneCanvasState({
      showRightSidePane: true,
      sidePaneFullView: false,
      prevSidePaneFullView: true,
      fullViewSurface: "side-pane",
      isDraggingSidePaneResize: false,
      suppressSidePaneAnimation: false,
    });
    expect(exitFullView).toEqual({
      showFullViewOverlay: false,
      showFullViewConversation: false,
      showSidePaneVisible: true,
      keepSidePaneSlotExpanded: true,
      animateSidePaneSlot: false,
    });
  });

  test("collapses slot without split animation when viewing Full View conversation or closing from Full View", () => {
    const fullViewConversation = resolveSidePaneCanvasState({
      showRightSidePane: true,
      sidePaneFullView: true,
      prevSidePaneFullView: true,
      fullViewSurface: "conversation",
      isDraggingSidePaneResize: false,
      suppressSidePaneAnimation: false,
    });
    expect(fullViewConversation).toEqual({
      showFullViewOverlay: false,
      showFullViewConversation: true,
      showSidePaneVisible: false,
      keepSidePaneSlotExpanded: false,
      animateSidePaneSlot: false,
    });

    const closeFromFullView = resolveSidePaneCanvasState({
      showRightSidePane: false,
      sidePaneFullView: false,
      prevSidePaneFullView: true,
      fullViewSurface: "side-pane",
      isDraggingSidePaneResize: false,
      suppressSidePaneAnimation: false,
    });
    expect(closeFromFullView).toEqual({
      showFullViewOverlay: false,
      showFullViewConversation: false,
      showSidePaneVisible: false,
      keepSidePaneSlotExpanded: false,
      animateSidePaneSlot: false,
    });
  });

  test("preserves animated open/close for regular Split toggles unless dragging or suppressed", () => {
    expect(
      resolveSidePaneCanvasState({
        showRightSidePane: false,
        sidePaneFullView: false,
        prevSidePaneFullView: false,
        fullViewSurface: "side-pane",
        isDraggingSidePaneResize: false,
        suppressSidePaneAnimation: false,
      }).animateSidePaneSlot,
    ).toBe(true);

    expect(
      resolveSidePaneCanvasState({
        showRightSidePane: true,
        sidePaneFullView: false,
        prevSidePaneFullView: false,
        fullViewSurface: "side-pane",
        isDraggingSidePaneResize: true,
        suppressSidePaneAnimation: false,
      }).animateSidePaneSlot,
    ).toBe(false);

    expect(
      resolveSidePaneCanvasState({
        showRightSidePane: true,
        sidePaneFullView: false,
        prevSidePaneFullView: false,
        fullViewSurface: "side-pane",
        isDraggingSidePaneResize: false,
        suppressSidePaneAnimation: true,
      }).animateSidePaneSlot,
    ).toBe(false);
  });
});

describe("useAnimatedResizablePanel", () => {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "window",
  );
  const originalActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  let activeRoot: Root | null = null;

  afterEach(() => {
    try {
      if (activeRoot) {
        act(() => {
          activeRoot?.unmount();
        });
      }
    } finally {
      activeRoot = null;
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = originalActEnv;
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    }
  });

  test("snaps non-animated open/close synchronously before paint without rAF delay, and animates regular toggles via rAF", () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const queuedFrames: FrameRequestCallback[] = [];
    const classes = new Set<string>();
    const styles = new Map<string, string>();
    const resizeCalls: Array<string | number> = [];
    let collapseCalls = 0;

    const fakeElement = {
      offsetWidth: 400,
      offsetHeight: 600,
      parentElement: null as {
        querySelectorAll: (selector: string) => ArrayLike<unknown>;
      } | null,
      classList: {
        add: (...items: string[]) => {
          for (const item of items) classes.add(item);
        },
        remove: (...items: string[]) => {
          for (const item of items) classes.delete(item);
        },
      },
      style: {
        setProperty: (key: string, value: string) => styles.set(key, value),
        removeProperty: (key: string) => {
          const prev = styles.get(key) ?? "";
          styles.delete(key);
          return prev;
        },
      },
      getAnimations: () => [],
    };
    fakeElement.parentElement = {
      querySelectorAll: (selector: string) =>
        selector === ":scope > [data-panel]" ? [fakeElement] : [],
    };

    const fakePanel: PanelImperativeHandle = {
      collapse: () => {
        collapseCalls += 1;
      },
      expand: () => {},
      getSize: () => ({ asPercentage: 45, inPixels: 450 }),
      isCollapsed: () => false,
      resize: (size) => {
        resizeCalls.push(size);
      },
    };

    class FakeNode {}
    Object.defineProperty(globalThis, "window", {
      value: {
        Node: FakeNode,
        Element: FakeNode,
        HTMLElement: FakeNode,
        HTMLIFrameElement: FakeNode,
        Error,
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: (cb: FrameRequestCallback) => {
          queuedFrames.push(cb);
          return queuedFrames.length;
        },
        cancelAnimationFrame: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
      },
      configurable: true,
      writable: true,
    });

    let latestIsAnimating = false;
    const renderHarness = (open: boolean, animate: boolean) =>
      createElement(AnimatedPanelHarness, {
        open,
        animate,
        panel: fakePanel,
        element: fakeElement as unknown as HTMLDivElement,
        onAnimatingChange: (animating) => {
          latestIsAnimating = animating;
        },
      });

    activeRoot = createRoot(createHookContainer());

    // Initial mount snaps synchronously.
    act(() => {
      activeRoot?.render(renderHarness(true, true));
    });
    expect(resizeCalls).toEqual(["45%"]);
    expect(queuedFrames).toHaveLength(0);
    expect(latestIsAnimating).toBe(false);

    // Non-animated collapse (e.g. Full View Conversation) snaps synchronously with zero rAF or CSS transition.
    act(() => {
      activeRoot?.render(renderHarness(false, false));
    });
    expect(collapseCalls).toBe(1);
    expect(queuedFrames).toHaveLength(0);
    expect(classes.size).toBe(0);
    expect(latestIsAnimating).toBe(false);

    // Non-animated expand (e.g. exiting Full View) snaps synchronously with zero rAF or locked width.
    act(() => {
      activeRoot?.render(renderHarness(true, false));
    });
    expect(resizeCalls).toEqual(["45%", "45%"]);
    expect(queuedFrames).toHaveLength(0);
    expect(styles.has("--pamu-pane-locked-width")).toBe(false);
    expect(latestIsAnimating).toBe(false);

    // Animated Split close uses CSS flex-grow transition + rAF.
    act(() => {
      activeRoot?.render(renderHarness(false, true));
    });
    expect(latestIsAnimating).toBe(true);
    expect(classes.has("transition-[flex-grow]")).toBe(true);
    expect(queuedFrames).toHaveLength(1);
    expect(collapseCalls).toBe(1);

    act(() => {
      queuedFrames[0]?.(0);
    });
    expect(collapseCalls).toBe(2);
  });
});
