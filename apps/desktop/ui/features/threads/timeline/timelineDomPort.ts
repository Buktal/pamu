/**
 * Browser DOM adapter implementing `TimelineViewportPort` over the timeline scroll container,
 * `@tanstack/react-virtual` frozen-history virtualizer, and window frame/timer schedulers.
 */

import type { Virtualizer } from "@tanstack/react-virtual";
import type { RefObject } from "react";
import type { TimelineViewportPort } from "./timelineViewportController";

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

// Creates a DOM-backed TimelineViewportPort bound to live container and virtualizer refs.
export function createDomTimelineViewportPort(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  virtualizerRef: RefObject<Virtualizer<HTMLDivElement, Element>>,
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
      virtualizerRef.current.measure();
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
