/**
 * Pure geometry helpers and single-flight latest-wins bounds pump for right-pane native child
 * WebView previews. Handles container/window clipping, floating-overlay intersection tests,
 * and ordered IPC coalescing without backlog or redundant updates.
 */
import type { BrowserViewportBounds } from "@pamu/contracts";

export interface ScreenRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface OverlayRectNode {
  getBoundingClientRect(): ScreenRect & { width: number; height: number };
  querySelectorAll?: (selector: string) => Iterable<OverlayRectNode>;
}

export const HIDDEN_BROWSER_BOUNDS: BrowserViewportBounds = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
};

const MIN_VISIBLE_DIMENSION_PX = 2;
const BOUNDS_EQUAL_EPSILON = 0.25;
const NESTED_FLOATING_SELECTOR =
  '[role="dialog"], [role="menu"], [role="listbox"]';

const committedBrowserNavSeqByTab = new Map<string, number>();
const inFlightNavSeqByTab = new Map<string, number>();

// Returns the last navigationSeq already committed to the native host WebView for `tabId`.
export function getCommittedBrowserNavSeq(tabId: string): number | undefined {
  return committedBrowserNavSeqByTab.get(tabId);
}

// Records that `navigationSeq` has been dispatched to the native host WebView for `tabId`.
export function setCommittedBrowserNavSeq(tabId: string, seq: number): void {
  committedBrowserNavSeqByTab.set(tabId, seq);
}

// Clears host keep-alive session tracking for a closed, failed, or LRU-evicted browser tab.
export function clearCommittedBrowserNavSeq(tabId: string): void {
  committedBrowserNavSeqByTab.delete(tabId);
  inFlightNavSeqByTab.delete(tabId);
}

// Reports whether a `navigateBrowserPreview` call is currently in flight for `tabId`.
export function isBrowserTabNavInFlight(tabId: string): boolean {
  return inFlightNavSeqByTab.has(tabId);
}

// Records the active in-flight `navigationSeq` for `tabId`.
export function setBrowserTabNavInFlight(tabId: string, seq: number): void {
  inFlightNavSeqByTab.set(tabId, seq);
}

// Clears the in-flight navigation marker when `seq` is omitted or still matches the latest in-flight seq.
export function clearBrowserTabNavInFlight(tabId: string, seq?: number): void {
  if (seq === undefined || inFlightNavSeqByTab.get(tabId) === seq) {
    inFlightNavSeqByTab.delete(tabId);
  }
}

// Clears all browser tab keep-alive session tracking state across the workspace shell.
export function clearAllBrowserSessionState(): void {
  committedBrowserNavSeqByTab.clear();
  inFlightNavSeqByTab.clear();
}

// Checks whether a floating popup or any visible cascading submenu inside it intersects `viewportRect`.
function doesElementOrSubmenuOcclude(
  element: OverlayRectNode,
  viewportRect: ScreenRect,
  marginPx: number,
): boolean {
  const rect = element.getBoundingClientRect();
  if (
    rect.width > 0 &&
    rect.height > 0 &&
    doRectsIntersect(viewportRect, rect, marginPx)
  ) {
    return true;
  }
  if (typeof element.querySelectorAll !== "function") return false;
  for (const nested of element.querySelectorAll(NESTED_FLOATING_SELECTOR)) {
    const nestedRect = nested.getBoundingClientRect();
    if (
      nestedRect.width > 0 &&
      nestedRect.height > 0 &&
      doRectsIntersect(viewportRect, nestedRect, marginPx)
    ) {
      return true;
    }
  }
  return false;
}

// Checks whether two screen-space rectangles intersect after expanding `b` by `marginPx`.
export function doRectsIntersect(
  a: ScreenRect,
  b: ScreenRect,
  marginPx = 2,
): boolean {
  return (
    a.left < b.right + marginPx &&
    a.right > b.left - marginPx &&
    a.top < b.bottom + marginPx &&
    a.bottom > b.top - marginPx
  );
}

// Checks whether any mounted floating overlay overlaps `viewportRect`; unmeasured null handles occlude conservatively.
export function doesFloatingOverlayOccludeRect(
  overlays: ReadonlyMap<string, OverlayRectNode | null>,
  viewportRect: ScreenRect,
  marginPx = 2,
): boolean {
  if (overlays.size === 0) return false;
  if (
    viewportRect.right - viewportRect.left < MIN_VISIBLE_DIMENSION_PX ||
    viewportRect.bottom - viewportRect.top < MIN_VISIBLE_DIMENSION_PX
  ) {
    return false;
  }
  for (const element of overlays.values()) {
    if (element === null) return true;
    if (doesElementOrSubmenuOcclude(element, viewportRect, marginPx)) {
      return true;
    }
  }
  return false;
}

// Intersects `viewportRect` against optional container and window bounds, returning null when collapsed.
export function clipViewportRectToContainer(
  viewportRect: ScreenRect,
  containerRect?: ScreenRect | null,
  windowBounds?: ScreenRect | null,
): ScreenRect | null {
  let left = viewportRect.left;
  let top = viewportRect.top;
  let right = viewportRect.right;
  let bottom = viewportRect.bottom;

  if (containerRect) {
    left = Math.max(left, containerRect.left);
    top = Math.max(top, containerRect.top);
    right = Math.min(right, containerRect.right);
    bottom = Math.min(bottom, containerRect.bottom);
  }
  if (windowBounds) {
    left = Math.max(left, windowBounds.left);
    top = Math.max(top, windowBounds.top);
    right = Math.min(right, windowBounds.right);
    bottom = Math.min(bottom, windowBounds.bottom);
  }
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return null;
  }
  if (
    right - left < MIN_VISIBLE_DIMENSION_PX ||
    bottom - top < MIN_VISIBLE_DIMENSION_PX
  ) {
    return null;
  }
  return { left, top, right, bottom };
}

// Measures the browser stage clipped to its side-pane inner content box and window viewport in CSS pixels.
export function measureClippedCssViewportRect(
  element: HTMLDivElement | null,
): ScreenRect | null {
  if (!element) return null;
  const viewportRect = element.getBoundingClientRect();
  const pane = element.closest<HTMLElement>(
    '[data-shell-region="workspace-side-pane"]',
  );
  let containerRect: ScreenRect | null = null;
  if (pane) {
    const paneRect = pane.getBoundingClientRect();
    const innerLeft = paneRect.left + pane.clientLeft;
    const innerTop = paneRect.top + pane.clientTop;
    containerRect = {
      left: innerLeft,
      top: innerTop,
      right: innerLeft + pane.clientWidth,
      bottom: innerTop + pane.clientHeight,
    };
  }
  const windowBounds: ScreenRect | null =
    typeof window !== "undefined"
      ? {
          left: 0,
          top: 0,
          right: window.innerWidth,
          bottom: window.innerHeight,
        }
      : null;
  return clipViewportRectToContainer(viewportRect, containerRect, windowBounds);
}

// Measures the browser stage clipped to its side-pane inner content box and window viewport, scaled by zoom.
export function measureClippedViewportBounds(
  element: HTMLDivElement | null,
  visible: boolean,
  zoomFactor: number,
): BrowserViewportBounds {
  if (!element || !visible) return HIDDEN_BROWSER_BOUNDS;
  if (typeof document !== "undefined" && document.hidden) {
    return HIDDEN_BROWSER_BOUNDS;
  }
  const clipped = measureClippedCssViewportRect(element);
  if (!clipped) return HIDDEN_BROWSER_BOUNDS;
  return {
    x: clipped.left * zoomFactor,
    y: clipped.top * zoomFactor,
    width: (clipped.right - clipped.left) * zoomFactor,
    height: (clipped.bottom - clipped.top) * zoomFactor,
    visible: true,
  };
}

// Compares two viewport bounds snapshots to suppress redundant IPC updates during idle frames.
export function areBrowserBoundsRoughlyEqual(
  a: BrowserViewportBounds,
  b: BrowserViewportBounds,
): boolean {
  if (a.visible !== b.visible) return false;
  if (!a.visible) return true;
  return (
    Math.abs(a.x - b.x) < BOUNDS_EQUAL_EPSILON &&
    Math.abs(a.y - b.y) < BOUNDS_EQUAL_EPSILON &&
    Math.abs(a.width - b.width) < BOUNDS_EQUAL_EPSILON &&
    Math.abs(a.height - b.height) < BOUNDS_EQUAL_EPSILON
  );
}

export interface BrowserBoundsPump {
  syncNow: () => void;
  forceSyncNow: () => void;
  hideNow: () => void;
  dispose: () => void;
}

// Creates a single-flight latest-wins pump that re-measures live DOM geometry after each in-flight IPC settles.
export function createBrowserBoundsPump(options: {
  measure: () => BrowserViewportBounds;
  send: (bounds: BrowserViewportBounds) => Promise<boolean>;
  onHostMissing?: (bounds: BrowserViewportBounds) => void;
}): BrowserBoundsPump {
  let inFlight = false;
  let dirty = false;
  let disposed = false;
  let lastSent: BrowserViewportBounds | null = null;

  const dispatch = (next: BrowserViewportBounds) => {
    if (lastSent && areBrowserBoundsRoughlyEqual(lastSent, next)) return;
    inFlight = true;
    dirty = false;
    lastSent = next;
    void options
      .send(next)
      .then(
        (alive) => {
          if (!disposed && next.visible && alive === false) {
            lastSent = null;
            options.onHostMissing?.(next);
          }
        },
        () => {},
      )
      .finally(() => {
        inFlight = false;
        if (!disposed && dirty) {
          syncNow();
        }
      });
  };

  const syncNow = () => {
    if (disposed) return;
    if (inFlight) {
      dirty = true;
      return;
    }
    dispatch(options.measure());
  };

  const forceSyncNow = () => {
    if (disposed) return;
    lastSent = null;
    if (inFlight) {
      dirty = true;
      return;
    }
    dispatch(options.measure());
  };

  const hideNow = () => {
    if (disposed) return;
    if (lastSent && !lastSent.visible && !inFlight) return;
    if (inFlight) {
      dirty = true;
      return;
    }
    dispatch(HIDDEN_BROWSER_BOUNDS);
  };

  const dispose = () => {
    disposed = true;
    dirty = false;
  };

  return { syncNow, forceSyncNow, hideNow, dispose };
}

// Subscribes to document visibility and window focus transitions so restored windows re-sync native WebView bounds.
export function subscribeBrowserWindowVisibilitySync(
  pump: Pick<BrowserBoundsPump, "syncNow" | "forceSyncNow" | "hideNow">,
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  let restoreRafId: number | null = null;
  const cancelRestoreRaf = () => {
    if (restoreRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(restoreRafId);
      restoreRafId = null;
    }
  };
  const scheduleRestoreSync = () => {
    cancelRestoreRaf();
    pump.forceSyncNow();
    if (typeof requestAnimationFrame === "function") {
      restoreRafId = requestAnimationFrame(() => {
        restoreRafId = null;
        pump.syncNow();
      });
    }
  };
  const handleVisibilityChange = () => {
    if (document.hidden) {
      cancelRestoreRaf();
      pump.hideNow();
      return;
    }
    scheduleRestoreSync();
  };
  const handleWindowFocus = () => {
    if (document.hidden) return;
    pump.syncNow();
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("focus", handleWindowFocus);
  return () => {
    cancelRestoreRaf();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("focus", handleWindowFocus);
  };
}
