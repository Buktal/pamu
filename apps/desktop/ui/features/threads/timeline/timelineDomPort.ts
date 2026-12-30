/**
 * Browser DOM adapter implementing `TimelineViewportPort` over the timeline scroll container,
 * `@tanstack/react-virtual` frozen-history virtualizer, and window frame/timer schedulers.
 */

import type { Virtualizer } from "@tanstack/react-virtual";
import type { RefObject } from "react";
import type {
  TimelineHeightCachePort,
  TimelineViewportPort,
} from "./timelineViewportController";

/** Shared DOM attribute names used by timeline rows and Mod+F search targets. */
export const TIMELINE_ROW_KEY_ATTR = "data-row-key";
export const TIMELINE_SEARCH_TARGET_ATTR = "data-search-target-id";

// Escapes an attribute value safely for querySelector across both browser and test environments.
export function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

export interface MountedFrozenRowMeasurement {
  index: number;
  key: string;
  height: number;
}

// Measures currently mounted direct frozen-history row elements in DOM order.
export function measureMountedFrozenRows(
  container: HTMLElement,
): MountedFrozenRowMeasurement[] {
  const measurements: MountedFrozenRowMeasurement[] = [];
  const elements = container.querySelectorAll<HTMLElement>(
    ":scope > [data-index]",
  );
  for (const element of elements) {
    const rawIndex = element.getAttribute("data-index");
    const key = element.getAttribute(TIMELINE_ROW_KEY_ATTR);
    const index = rawIndex !== null ? Number(rawIndex) : Number.NaN;
    const height = element.getBoundingClientRect().height;
    if (Number.isInteger(index) && index >= 0 && key && height > 0) {
      measurements.push({ index, key, height });
    }
  }
  return measurements;
}

// Reads a timeline row element's border-box height from ResizeObserverEntry without forcing layout reflow.
export function readTimelineElementHeight(
  element: Element,
  entry?: ResizeObserverEntry,
): number {
  const borderBox = Array.isArray(entry?.borderBoxSize)
    ? entry.borderBoxSize[0]
    : entry?.borderBoxSize;
  if (borderBox && borderBox.blockSize > 0) {
    return borderBox.blockSize;
  }
  if (entry && entry.contentRect.height > 0) {
    return entry.contentRect.height;
  }
  return element.getBoundingClientRect().height;
}

// Updates cached and virtualized sizes for any mounted frozen row whose committed DOM height diverged.
export function reconcileMountedFrozenRows(
  container: HTMLElement,
  virtualizer: Pick<
    Virtualizer<HTMLDivElement, Element>,
    "measurementsCache" | "resizeItem"
  >,
  heightCache: TimelineHeightCachePort,
): void {
  for (const entry of measureMountedFrozenRows(container)) {
    const cached = virtualizer.measurementsCache[entry.index]?.size;
    if (cached === undefined || Math.abs(entry.height - cached) > 0.5) {
      heightCache.set(entry.key, entry.height);
      virtualizer.resizeItem(entry.index, entry.height);
    }
  }
}

// Creates a DOM-backed TimelineViewportPort bound to live container, frozen-history, virtualizer, and height cache.
export function createDomTimelineViewportPort(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  frozenHistoryRef: RefObject<HTMLDivElement | null>,
  virtualizerRef: RefObject<Virtualizer<HTMLDivElement, Element>>,
  heightCache: TimelineHeightCachePort,
): TimelineViewportPort {
  return {
    getScrollMetrics() {
      const node = scrollContainerRef.current;
      if (!node) return null;
      return {
        scrollTop: node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
      };
    },
    setScrollTop(scrollTop) {
      const node = scrollContainerRef.current;
      if (!node) return 0;
      node.scrollTop = scrollTop;
      return node.scrollTop;
    },
    scrollFrozenRowToIndex(index, align) {
      virtualizerRef.current.scrollToIndex(index, { align });
    },
    scrollLiveTailRowIntoView(rowKey, block) {
      const node = scrollContainerRef.current;
      if (!node) return false;
      const rowEl = node.querySelector<HTMLElement>(
        `[${TIMELINE_ROW_KEY_ATTR}="${escapeAttrValue(rowKey)}"]`,
      );
      if (!rowEl) return false;
      rowEl.scrollIntoView({ block, behavior: "instant" });
      return true;
    },
    scrollSearchTargetIntoView(rowKey, targetId) {
      const node = scrollContainerRef.current;
      if (!node) return false;
      const escapedRowKey = escapeAttrValue(rowKey);
      const selector = targetId
        ? `[${TIMELINE_ROW_KEY_ATTR}="${escapedRowKey}"] [${TIMELINE_SEARCH_TARGET_ATTR}="${escapeAttrValue(targetId)}"]`
        : `[${TIMELINE_ROW_KEY_ATTR}="${escapedRowKey}"]`;
      const targetEl = node.querySelector<HTMLElement>(selector);
      if (!targetEl) return false;
      targetEl.scrollIntoView({ block: "center", behavior: "instant" });
      return true;
    },
    remeasureFrozenRows() {
      const virtualizer = virtualizerRef.current;
      const container = frozenHistoryRef.current;
      const snapshot = container ? measureMountedFrozenRows(container) : [];
      // Seed cache BEFORE measure() so estimateSize retains mounted heights instead of collapsing to 180px.
      for (const entry of snapshot) {
        heightCache.set(entry.key, entry.height);
      }
      virtualizer.measure();
      for (const entry of snapshot) {
        virtualizer.resizeItem(entry.index, entry.height);
      }
    },
    requestAnimationFrame(callback) {
      return requestAnimationFrame(callback);
    },
    cancelAnimationFrame(handle) {
      cancelAnimationFrame(handle);
    },
    setTimeout(callback, ms) {
      return globalThis.setTimeout(callback, ms);
    },
    clearTimeout(handle) {
      globalThis.clearTimeout(handle);
    },
  };
}
