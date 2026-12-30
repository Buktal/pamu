/**
 * Pure scroll anchoring rules for the partitioned conversation timeline.
 * Gives upward user movement strict precedence over bottom pinning while tolerating
 * content shrinkage that clamps scrollTop at the exact bottom edge.
 */

import type { TimelineRow, TimelineSearchMatch } from "./timelineModel";

/** Distance in pixels from the bottom edge within which the timeline counts as pinned to bottom. */
export const BOTTOM_PIN_THRESHOLD_PX = 36;

/** Distance in pixels from the top edge within which scrolling automatically loads an older history page. */
export const TOP_AUTOLOAD_THRESHOLD_PX = 160;

/** Pixel tolerance for recognizing a scroll event that matches our own programmatic scrollTop assignment. */
export const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 2;

/** Keyboard keys that initiate deliberate upward scrolling inside the timeline viewport. */
export const UPWARD_SCROLL_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);

/** Default duration in milliseconds before an anchored-turn highlight ring clears automatically. */
export const ANCHOR_HIGHLIGHT_CLEAR_MS = 2_400;

export interface LiveTailRowMeasurement {
  key: string;
  height: number;
}

export interface TimelineViewportPort {
  getScrollMetrics(): ScrollMetrics | null;
  setScrollTop(scrollTop: number): number;
  scrollFrozenRowToIndex(index: number, align: "center" | "auto"): void;
  scrollLiveTailRowIntoView(
    rowKey: string,
    block: "center" | "nearest",
  ): boolean;
  scrollSearchTargetIntoView(rowKey: string, targetId: string | null): boolean;
  remeasureFrozenRows(): void;
  requestAnimationFrame(callback: () => void): number;
  cancelAnimationFrame(handle: number): void;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface TimelineScrollMemoryPort {
  getScroll(threadId: string): ScrollAnchorState | undefined;
  saveScroll(threadId: string, state: ScrollAnchorState): void;
  expandDisclosures(threadId: string, keys: readonly string[]): boolean;
}

export interface TimelineHeightCachePort {
  set(key: string, heightPx: number): void;
  clear(): void;
}

export interface TimelineViewportCallbacks {
  onPinnedChange?: (pinnedToBottom: boolean) => void;
  onClearAnchoredTurn?: () => void;
  onLoadOlderHistory?: () => void;
  onSyncSearchHighlights?: () => void;
}

export interface TimelineViewportControllerOptions
  extends TimelineViewportCallbacks {
  port: TimelineViewportPort;
  memory: TimelineScrollMemoryPort;
  heightCache: TimelineHeightCachePort;
  initialThreadId: string;
  anchorHighlightClearMs?: number;
}

export interface TimelineLayoutSnapshot {
  threadId: string;
  frozenRowKeys: readonly string[];
  totalSize: number;
  rowCount: number;
  tailSignature: string;
  isStreaming: boolean;
}

export interface TimelineScrollContext {
  hasMoreHistory: boolean;
  loadingOlder: boolean;
  hasAnchoredTurn: boolean;
}

export interface SyncAnchoredTurnParams {
  anchoredTurnId: string | null;
  anchorNonce: number;
  rows: readonly TimelineRow[];
  frozenCount: number;
}

export interface JumpToSearchMatchParams {
  match: TimelineSearchMatch | undefined;
  frozenCount: number;
}

/** Maximum distance from bottom that still counts as a browser clamp when pinned content shrinks. */
const SHRINK_CLAMP_BOTTOM_TOLERANCE_PX = 2;

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ScrollAnchorState {
  pinnedToBottom: boolean;
  scrollTop: number;
}

// Determines whether a scroll container is positioned within the bottom pin threshold.
export function isNearBottom(
  metrics: ScrollMetrics,
  thresholdPx: number = BOTTOM_PIN_THRESHOLD_PX,
): boolean {
  const distanceFromBottom =
    metrics.scrollHeight - (metrics.scrollTop + metrics.clientHeight);
  return distanceFromBottom <= thresholdPx;
}

// Checks whether an observed scrollTop matches our own pending programmatic scroll assignment.
export function isProgrammaticScrollEvent(
  scrollTop: number,
  expectedProgrammaticScrollTop: number | null,
): boolean {
  return (
    expectedProgrammaticScrollTop !== null &&
    Math.abs(scrollTop - expectedProgrammaticScrollTop) <=
      PROGRAMMATIC_SCROLL_TOLERANCE_PX
  );
}

// Computes the next scroll anchor state while giving upward user movement strict precedence over bottom pinning.
export function computeNextAnchorOnScroll(
  previous: ScrollAnchorState,
  metrics: ScrollMetrics,
  expectedProgrammaticScrollTop: number | null,
  thresholdPx: number = BOTTOM_PIN_THRESHOLD_PX,
): ScrollAnchorState {
  // Only treat an event as programmatic when scrollTop matches the exact target we just assigned.
  if (
    isProgrammaticScrollEvent(metrics.scrollTop, expectedProgrammaticScrollTop)
  ) {
    return {
      pinnedToBottom: previous.pinnedToBottom,
      scrollTop: metrics.scrollTop,
    };
  }

  // Upward movement immediately unpins, unless content shrank while pinned and the browser clamped to the exact bottom edge.
  if (metrics.scrollTop < previous.scrollTop - 1) {
    if (
      previous.pinnedToBottom &&
      isNearBottom(metrics, SHRINK_CLAMP_BOTTOM_TOLERANCE_PX)
    ) {
      return {
        pinnedToBottom: true,
        scrollTop: metrics.scrollTop,
      };
    }
    return {
      pinnedToBottom: false,
      scrollTop: metrics.scrollTop,
    };
  }

  // If currently pinned and scrollTop did not move upward, content grew from streaming—stay pinned.
  if (previous.pinnedToBottom) {
    return {
      pinnedToBottom: true,
      scrollTop: metrics.scrollTop,
    };
  }

  // When already unpinned, only re-pin on deliberate downward scrolling that reaches the bottom zone.
  if (
    metrics.scrollTop > previous.scrollTop &&
    isNearBottom(metrics, thresholdPx)
  ) {
    return {
      pinnedToBottom: true,
      scrollTop: metrics.scrollTop,
    };
  }

  return {
    pinnedToBottom: false,
    scrollTop: metrics.scrollTop,
  };
}

// Determines whether scrolling near the top edge should automatically load an older history page.
export function shouldAutoloadOlderHistory(
  metrics: ScrollMetrics,
  hasMoreHistory: boolean,
  isLoadingOlder: boolean,
  thresholdPx: number = TOP_AUTOLOAD_THRESHOLD_PX,
): boolean {
  if (!hasMoreHistory || isLoadingOlder) return false;
  if (metrics.scrollHeight <= metrics.clientHeight) return false;
  return metrics.scrollTop <= thresholdPx;
}

// Counts how many older rows were prepended ahead of the previous leading row, or returns 0 when unchanged/replaced.
export function computePrependedRowCount(
  previousKeys: readonly string[],
  nextKeys: readonly string[],
): number {
  const previousFirst = previousKeys[0];
  if (!previousFirst || nextKeys.length <= previousKeys.length) {
    return 0;
  }
  const shiftedIndex = nextKeys.indexOf(previousFirst);
  if (shiftedIndex <= 0) {
    return 0;
  }
  if (
    previousKeys.length > 1 &&
    nextKeys[shiftedIndex + 1] !== previousKeys[1]
  ) {
    return 0;
  }
  return shiftedIndex;
}

// Computes the compensated scrollTop after prepending older rows of total height addedHeightPx so reading position stays fixed.
export function computePrependedScrollTop(
  previousScrollTop: number,
  addedHeightPx: number,
): number {
  return Math.max(0, previousScrollTop + Math.max(0, addedHeightPx));
}
