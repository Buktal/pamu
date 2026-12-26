/**
 * Framework-agnostic headless controller for `ConversationTimeline` governing scroll anchoring,
 * programmatic scroll suppression, thread-switch restore (including clamped-layout deferral),
 * prepend scroll-height compensation, streaming auto-follow, anchored-turn jumps, and Mod+F
 * search match jumps over an injectable `TimelineViewportPort`.
 */

import {
  computeNextAnchorOnScroll,
  computePrependedRowCount,
  computePrependedScrollTop,
  isProgrammaticScrollEvent,
  PROGRAMMATIC_SCROLL_TOLERANCE_PX,
  type ScrollAnchorState,
  type ScrollMetrics,
  shouldAutoloadOlderHistory,
} from "./scrollAnchor";
import {
  resolveAnchoredTimelineRowIndex,
  type TimelineRow,
  type TimelineSearchMatch,
} from "./timelineModel";

/** Keyboard keys that initiate deliberate upward scrolling inside the timeline viewport. */
export const UPWARD_SCROLL_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);

/** Default duration in milliseconds before an anchored-turn highlight ring clears automatically. */
export const ANCHOR_HIGHLIGHT_CLEAR_MS = 2_400;

/** Fallback window in milliseconds to suppress top autoload and re-pinning during smooth turn jumps. */
const MANUAL_NAV_SMOOTH_SUPPRESS_MS = 650;
const MANUAL_NAV_INSTANT_SUPPRESS_MS = 80;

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

/**
 * Coordinates one conversation timeline viewport against an injectable DOM or in-memory port.
 * Unifies frozen-zone virtualizer and live-tail row navigation, enforces upward user scroll
 * precedence, and orders thread-switch restore, prepend compensation, and streaming follow deterministically.
 */
export class TimelineViewportController {
  private readonly port: TimelineViewportPort;
  private readonly memory: TimelineScrollMemoryPort;
  private readonly heightCache: TimelineHeightCachePort;
  private readonly anchorHighlightClearMs: number;
  private callbacks: TimelineViewportCallbacks;

  private disposed = false;
  private initialized = false;
  private activeThreadId: string;
  private anchor: ScrollAnchorState = { pinnedToBottom: true, scrollTop: 0 };

  private expectedProgrammaticTop: number | null = null;
  private inProgrammaticAction = false;
  private pendingRestoreTop: number | null = null;
  private suppressAutoload = false;
  private manualNavJumpActive = false;
  private isStreaming = false;
  private needsInitialBottomSettle = false;
  private suppressItemSizeAdjustment = false;

  private prevFrozenKeys: readonly string[] = [];
  private prevTotalSize = 0;
  private prevRowCount = 0;
  private prevTailSignature = "";
  private lastViewportWidth = 0;
  private lastScrolledAnchorKey: string | null = null;

  private programmaticFrame: number | null = null;
  private autoloadFrame: number | null = null;
  private searchJumpFrame: number | null = null;
  private anchorClearTimer: ReturnType<typeof setTimeout> | null = null;
  private manualNavTimer: ReturnType<typeof setTimeout> | null = null;

  // Initializes controller bindings and default pinned-to-bottom anchor state for the active thread.
  constructor(options: TimelineViewportControllerOptions) {
    this.port = options.port;
    this.memory = options.memory;
    this.heightCache = options.heightCache;
    this.activeThreadId = options.initialThreadId;
    this.anchorHighlightClearMs =
      options.anchorHighlightClearMs ?? ANCHOR_HIGHLIGHT_CLEAR_MS;
    this.callbacks = {
      onPinnedChange: options.onPinnedChange,
      onClearAnchoredTurn: options.onClearAnchoredTurn,
      onLoadOlderHistory: options.onLoadOlderHistory,
      onSyncSearchHighlights: options.onSyncSearchHighlights,
    };
  }

  // Updates reactive callback listeners without recreating controller state or cancelling active timers.
  public setCallbacks(callbacks: TimelineViewportCallbacks): void {
    this.callbacks = callbacks;
  }

  // Returns whether the viewport is currently pinned to automatic bottom-following.
  public getPinnedToBottom(): boolean {
    return this.anchor.pinnedToBottom;
  }

  // Returns the current scroll anchor snapshot tracked by this controller.
  public getAnchor(): ScrollAnchorState {
    return this.anchor;
  }

  // Returns whether this controller has been permanently disposed.
  public isDisposed(): boolean {
    return this.disposed;
  }

  // Reconciles thread switches, prepended history compensation, deferred restores, and pinned streaming follow in one ordered pass.
  public syncLayout(snapshot: TimelineLayoutSnapshot): void {
    if (this.disposed) return;

    if (!this.initialized || snapshot.threadId !== this.activeThreadId) {
      this.applyThreadSwitch(snapshot);
      return;
    }

    const prependedCount = computePrependedRowCount(
      this.prevFrozenKeys,
      snapshot.frozenRowKeys,
    );
    const deltaHeight = Math.max(0, snapshot.totalSize - this.prevTotalSize);
    const totalSizeChanged = snapshot.totalSize !== this.prevTotalSize;
    const rowCountChanged = snapshot.rowCount !== this.prevRowCount;
    const tailChanged = snapshot.tailSignature !== this.prevTailSignature;

    this.prevFrozenKeys = snapshot.frozenRowKeys;
    this.prevTotalSize = snapshot.totalSize;
    this.prevRowCount = snapshot.rowCount;
    this.prevTailSignature = snapshot.tailSignature;
    this.isStreaming = snapshot.isStreaming;

    // Prepend compensation takes precedence when older rows insert ahead of an unpinned reading position.
    if (prependedCount > 0 && deltaHeight > 0 && !this.anchor.pinnedToBottom) {
      this.compensatePrependedHeight(deltaHeight);
      return;
    }

    // Re-apply a clamped thread-switch restore once measured virtualizer height catches up.
    if (this.pendingRestoreTop !== null && !this.anchor.pinnedToBottom) {
      this.applyDeferredRestore(this.pendingRestoreTop);
      return;
    }

    // Keep pinned timelines at bottom on new rows/tail updates, streaming growth, or initial mount settle only.
    if (
      this.anchor.pinnedToBottom &&
      snapshot.rowCount > 0 &&
      (rowCountChanged ||
        tailChanged ||
        (totalSizeChanged &&
          (snapshot.isStreaming || this.needsInitialBottomSettle)))
    ) {
      this.runProgrammaticScroll((metrics) => {
        this.port.setScrollTop(metrics.scrollHeight);
      }, true);
    }
  }

  // Handles direct-DOM virtualizer layout changes, keeping prevTotalSize fresh and honoring deferred restores.
  public handleVirtualLayoutChange(
    totalSize: number,
    frozenCount: number,
  ): void {
    if (this.disposed) return;
    if (frozenCount === this.prevFrozenKeys.length) {
      this.prevTotalSize = totalSize;
    }
    if (this.suppressItemSizeAdjustment) return;
    if (this.pendingRestoreTop !== null && !this.anchor.pinnedToBottom) {
      this.applyDeferredRestore(this.pendingRestoreTop);
      return;
    }
    if (
      this.anchor.pinnedToBottom &&
      (this.isStreaming || this.needsInitialBottomSettle)
    ) {
      this.runProgrammaticScroll((metrics) => {
        this.port.setScrollTop(metrics.scrollHeight);
      }, true);
    }
  }

  // Marks direct user interaction (pointer/click inside timeline) so idle expand/collapse never yanks scroll.
  public markUserInteraction(): void {
    if (this.disposed) return;
    this.needsInitialBottomSettle = false;
  }

  // Determines whether TanStack Virtual should shift scrollOffset when an item changes size.
  public shouldAdjustScrollForItemSizeChange(
    itemEnd: number,
    scrollOffset: number,
  ): boolean {
    if (
      this.disposed ||
      this.suppressItemSizeAdjustment ||
      this.inProgrammaticAction ||
      this.anchor.pinnedToBottom ||
      this.pendingRestoreTop !== null ||
      this.manualNavJumpActive
    ) {
      return false;
    }
    return itemEnd <= scrollOffset;
  }

  // Processes container scroll events, guarding programmatic scrolls, updating pin state, and triggering top autoload.
  public handleScroll(context: TimelineScrollContext): void {
    if (this.disposed || this.inProgrammaticAction) return;
    const metrics = this.port.getScrollMetrics();
    if (!metrics) return;

    const isProgrammatic = isProgrammaticScrollEvent(
      metrics.scrollTop,
      this.expectedProgrammaticTop,
    );

    if (!isProgrammatic) {
      this.pendingRestoreTop = null;
      this.needsInitialBottomSettle = false;
      if (context.hasAnchoredTurn) {
        this.clearAnchorTimer();
        this.callbacks.onClearAnchoredTurn?.();
      }
    }

    const next = this.manualNavJumpActive
      ? { pinnedToBottom: false, scrollTop: metrics.scrollTop }
      : computeNextAnchorOnScroll(
          this.anchor,
          metrics,
          this.expectedProgrammaticTop,
        );
    if (!next.pinnedToBottom) {
      this.expectedProgrammaticTop = null;
    }

    this.setAnchor(next);
    if (this.pendingRestoreTop === null) {
      this.memory.saveScroll(this.activeThreadId, next);
    }

    if (
      !isProgrammatic &&
      !this.suppressAutoload &&
      !this.manualNavJumpActive &&
      shouldAutoloadOlderHistory(
        metrics,
        context.hasMoreHistory,
        context.loadingOlder,
      )
    ) {
      this.callbacks.onLoadOlderHistory?.();
    }
  }

  // Unpins immediately on upward wheel gestures so streaming deltas never pull the user back down.
  public handleWheel(deltaY: number): void {
    this.needsInitialBottomSettle = false;
    this.completeManualNavigationScroll();
    if (deltaY < 0) {
      this.unpinImmediately();
    }
  }

  // Unpins immediately on upward keyboard navigation and clears initial bottom settle on disclosure toggle keys.
  public handleKeyDown(key: string, isComposing: boolean): void {
    if (isComposing) return;
    if (key === "Enter" || key === " ") {
      this.needsInitialBottomSettle = false;
      return;
    }
    if (UPWARD_SCROLL_KEYS.has(key)) {
      this.needsInitialBottomSettle = false;
      this.completeManualNavigationScroll();
      this.unpinImmediately();
    }
  }

  // Immediately breaks bottom pinning when the user initiates upward movement inside a scrollable viewport.
  public unpinImmediately(): void {
    if (this.disposed) return;
    this.pendingRestoreTop = null;
    this.needsInitialBottomSettle = false;
    const metrics = this.port.getScrollMetrics();
    if (!metrics || !this.anchor.pinnedToBottom) return;
    if (metrics.scrollHeight <= metrics.clientHeight) return;

    this.expectedProgrammaticTop = null;
    this.setAnchor({ pinnedToBottom: false, scrollTop: metrics.scrollTop });
    this.memory.saveScroll(this.activeThreadId, this.anchor);
  }

  // Ends manual turn-navigation autoload/re-pin suppression once smooth scrolling settles or user input arrives.
  public completeManualNavigationScroll(): void {
    if (this.manualNavTimer !== null) {
      this.port.clearTimeout(this.manualNavTimer);
      this.manualNavTimer = null;
    }
    if (this.manualNavJumpActive) {
      this.manualNavJumpActive = false;
      this.suppressAutoload = false;
    }
  }

  // Unpins from bottom and suppresses top autoload across smooth turn jumps without unpinning non-scrollable views.
  public runManualNavigationScroll(
    scrollAction: () => void,
    smooth = true,
  ): void {
    if (this.disposed) return;
    const metrics = this.port.getScrollMetrics();
    if (!metrics || metrics.scrollHeight <= metrics.clientHeight) {
      return;
    }
    this.completeManualNavigationScroll();
    this.clearAutoloadFrame();
    this.pendingRestoreTop = null;
    this.needsInitialBottomSettle = false;
    this.unpinImmediately();
    this.suppressAutoload = true;
    this.manualNavJumpActive = true;
    this.runProgrammaticScroll(() => {
      scrollAction();
    }, false);
    this.manualNavTimer = this.port.setTimeout(
      () => this.completeManualNavigationScroll(),
      smooth ? MANUAL_NAV_SMOOTH_SUPPRESS_MS : MANUAL_NAV_INSTANT_SUPPRESS_MS,
    );
  }

  // Scrolls immediately to the bottom edge and re-pins automatic following.
  public scrollToBottom(): void {
    if (this.disposed) return;
    this.completeManualNavigationScroll();
    this.pendingRestoreTop = null;
    this.runProgrammaticScroll((metrics) => {
      this.port.setScrollTop(metrics.scrollHeight);
    }, true);
  }

  // Invalidates cached row heights and triggers re-measurement when content column width changes materially.
  public handleViewportResize(widthPx: number): void {
    if (this.disposed) return;
    const width = Math.round(widthPx);
    if (
      width > 0 &&
      this.lastViewportWidth > 0 &&
      width !== this.lastViewportWidth
    ) {
      this.remeasureWithoutScrollJump();
    }
    if (width > 0) {
      this.lastViewportWidth = width;
    }
  }

  // Invalidates cached row heights and safely re-measures mounted rows after UI font-size changes.
  public handleTypographyResize(): void {
    if (this.disposed) return;
    this.remeasureWithoutScrollJump();
  }

  // Clears height cache and remeasures mounted rows while suppressing scroll jumps and preserving bottom pin.
  private remeasureWithoutScrollJump(): void {
    const wasPinned = this.anchor.pinnedToBottom;
    this.heightCache.clear();
    this.suppressItemSizeAdjustment = true;
    try {
      this.port.remeasureFrozenRows();
    } finally {
      this.suppressItemSizeAdjustment = false;
    }
    if (wasPinned) {
      this.runProgrammaticScroll((metrics) => {
        this.port.setScrollTop(metrics.scrollHeight);
      }, true);
    }
  }

  // Records measured live-tail row heights for smooth freeze transitions and keeps pinned viewports at bottom.
  public handleLiveTailResize(
    measurements: readonly LiveTailRowMeasurement[],
  ): void {
    if (this.disposed) return;
    for (const entry of measurements) {
      if (entry.key && entry.height > 0) {
        this.heightCache.set(entry.key, entry.height);
      }
    }
    if (this.anchor.pinnedToBottom) {
      this.runProgrammaticScroll((metrics) => {
        this.port.setScrollTop(metrics.scrollHeight);
      }, true);
    }
  }

  // Centers the viewport on an anchor-loaded turn row (frozen or live tail) and arms automatic highlight dismissal.
  public syncAnchoredTurn(params: SyncAnchoredTurnParams): void {
    if (this.disposed) return;
    if (!params.anchoredTurnId) {
      this.clearAnchorTimer();
      return;
    }

    const anchorKey = `${params.anchoredTurnId}:${params.anchorNonce}`;
    if (this.lastScrolledAnchorKey === anchorKey) {
      return;
    }

    const targetRowIndex = resolveAnchoredTimelineRowIndex(
      params.rows,
      params.anchoredTurnId,
    );
    if (targetRowIndex === -1) return;

    this.lastScrolledAnchorKey = anchorKey;
    this.pendingRestoreTop = null;

    const rowKey = params.rows[targetRowIndex]?.key;
    this.runProgrammaticScroll(() => {
      this.scrollRowIntoView(targetRowIndex, rowKey, params.frozenCount);
    }, false);

    this.clearAnchorTimer();
    if (this.callbacks.onClearAnchoredTurn) {
      this.anchorClearTimer = this.port.setTimeout(() => {
        this.anchorClearTimer = null;
        this.callbacks.onClearAnchoredTurn?.();
      }, this.anchorHighlightClearMs);
    }
  }

  // Expands collapsed match disclosures, navigates frozen or live-tail rows, and centers the exact target after mount.
  public jumpToSearchMatch(params: JumpToSearchMatchParams): void {
    if (this.disposed || !params.match) return;
    const activeMatch = params.match;

    this.clearSearchJumpFrame();
    this.pendingRestoreTop = null;
    this.needsInitialBottomSettle = false;

    const didExpand =
      activeMatch.expandKeys.length > 0
        ? this.memory.expandDisclosures(
            this.activeThreadId,
            activeMatch.expandKeys,
          )
        : false;

    this.runProgrammaticScroll(() => {
      this.scrollRowIntoView(
        activeMatch.rowIndex,
        activeMatch.rowKey,
        params.frozenCount,
      );
    }, false);

    // Wait 1 frame for virtualizer mount (or 2 frames when disclosure expansion must render first).
    const focusTarget = () => {
      if (this.disposed) return;
      this.executeProgrammaticScroll(
        () =>
          this.port.scrollSearchTargetIntoView(
            activeMatch.rowKey,
            activeMatch.targetId,
          ),
        false,
      );
      this.callbacks.onSyncSearchHighlights?.();
    };

    this.searchJumpFrame = this.port.requestAnimationFrame(() => {
      if (didExpand) {
        this.searchJumpFrame = this.port.requestAnimationFrame(() => {
          this.searchJumpFrame = null;
          focusTarget();
        });
      } else {
        this.searchJumpFrame = null;
        focusTarget();
      }
    });
  }

  // Cancels all scheduled animation frames and timers without permanently locking out StrictMode remounts.
  public cancelPendingWork(): void {
    this.clearProgrammaticFrame();
    this.clearAutoloadFrame();
    this.clearSearchJumpFrame();
    this.clearAnchorTimer();
    this.completeManualNavigationScroll();
    this.suppressAutoload = false;
  }

  // Cancels all pending work and permanently marks this controller disposed.
  public dispose(): void {
    this.disposed = true;
    this.cancelPendingWork();
  }

  // Navigates to a row using the virtualizer for frozen history or direct DOM scroll for the live tail.
  private scrollRowIntoView(
    rowIndex: number,
    rowKey: string | undefined,
    frozenCount: number,
  ): void {
    if (rowIndex < frozenCount) {
      this.port.scrollFrozenRowToIndex(rowIndex, "center");
    } else if (rowKey) {
      this.port.scrollLiveTailRowIntoView(rowKey, "center");
    }
  }

  // Resets thread-scoped tracking and restores the saved reading anchor without overwriting clamped offsets.
  private applyThreadSwitch(snapshot: TimelineLayoutSnapshot): void {
    this.clearSearchJumpFrame();
    this.clearAnchorTimer();
    this.clearAutoloadFrame();
    this.completeManualNavigationScroll();
    this.suppressAutoload = false;

    this.initialized = true;
    this.activeThreadId = snapshot.threadId;
    this.prevFrozenKeys = snapshot.frozenRowKeys;
    this.prevTotalSize = snapshot.totalSize;
    this.prevRowCount = snapshot.rowCount;
    this.prevTailSignature = snapshot.tailSignature;
    this.isStreaming = snapshot.isStreaming;
    this.lastScrolledAnchorKey = null;

    const saved = this.memory.getScroll(snapshot.threadId) ?? {
      pinnedToBottom: true,
      scrollTop: 0,
    };
    this.needsInitialBottomSettle = saved.pinnedToBottom;
    this.pendingRestoreTop = saved.pinnedToBottom ? null : saved.scrollTop;

    this.runProgrammaticScroll(
      (metrics) => {
        const appliedTop = this.port.setScrollTop(
          saved.pinnedToBottom ? metrics.scrollHeight : saved.scrollTop,
        );
        if (
          !saved.pinnedToBottom &&
          appliedTop >= saved.scrollTop - PROGRAMMATIC_SCROLL_TOLERANCE_PX
        ) {
          this.pendingRestoreTop = null;
        }
      },
      saved.pinnedToBottom,
      { persist: saved.pinnedToBottom },
    );
  }

  // Re-applies a deferred thread-switch scroll restore without persisting intermediate clamped offsets.
  private applyDeferredRestore(targetTop: number): void {
    this.runProgrammaticScroll(
      () => {
        const appliedTop = this.port.setScrollTop(targetTop);
        if (appliedTop >= targetTop - PROGRAMMATIC_SCROLL_TOLERANCE_PX) {
          this.pendingRestoreTop = null;
        }
      },
      false,
      { persist: false },
    );
  }

  // Shifts scrollTop downward by prepended row height while suppressing top autoload for one frame.
  private compensatePrependedHeight(deltaHeight: number): void {
    const metrics = this.port.getScrollMetrics();
    if (!metrics) return;

    this.pendingRestoreTop = null;
    const compensatedTop = computePrependedScrollTop(
      metrics.scrollTop,
      deltaHeight,
    );
    this.clearAutoloadFrame();
    this.suppressAutoload = true;

    this.runProgrammaticScroll(() => {
      this.port.setScrollTop(compensatedTop);
    }, false);

    this.autoloadFrame = this.port.requestAnimationFrame(() => {
      this.suppressAutoload = false;
      this.autoloadFrame = null;
    });
  }

  // Executes an unconditional programmatic scroll action while guarding expected scrollTop.
  private runProgrammaticScroll(
    action: (metrics: ScrollMetrics) => void,
    nextPinned: boolean,
    options?: { persist?: boolean },
  ): void {
    this.executeProgrammaticScroll(
      (metrics) => {
        action(metrics);
        return true;
      },
      nextPinned,
      options,
    );
  }

  // Executes a programmatic scroll action while suppressing re-entrant scroll handling and recording expected scrollTop.
  private executeProgrammaticScroll(
    action: (metrics: ScrollMetrics) => boolean,
    nextPinned: boolean,
    options?: { persist?: boolean },
  ): void {
    if (this.disposed) return;
    const before = this.port.getScrollMetrics();
    if (!before) return;

    let actionApplied = false;
    this.inProgrammaticAction = true;
    try {
      actionApplied = action(before);
    } finally {
      this.inProgrammaticAction = false;
    }

    if (!actionApplied) return;

    this.clearProgrammaticFrame();
    const after = this.port.getScrollMetrics();
    const targetTop = after?.scrollTop ?? before.scrollTop;
    this.expectedProgrammaticTop = targetTop;
    this.setAnchor({ pinnedToBottom: nextPinned, scrollTop: targetTop });

    if (options?.persist !== false) {
      this.memory.saveScroll(this.activeThreadId, this.anchor);
    }

    // Clear expectedProgrammaticTop on the next frame without touching anchor so user scrolls are never overwritten.
    this.programmaticFrame = this.port.requestAnimationFrame(() => {
      this.expectedProgrammaticTop = null;
      this.programmaticFrame = null;
    });
  }

  // Updates tracked anchor state and notifies listeners only when bottom-pin status changes.
  private setAnchor(next: ScrollAnchorState): void {
    const pinChanged = this.anchor.pinnedToBottom !== next.pinnedToBottom;
    this.anchor = next;
    if (pinChanged) {
      this.callbacks.onPinnedChange?.(next.pinnedToBottom);
    }
  }

  // Cancels any pending programmatic-scroll expectation clear frame and clears its tracked offset.
  private clearProgrammaticFrame(): void {
    if (this.programmaticFrame !== null) {
      this.port.cancelAnimationFrame(this.programmaticFrame);
      this.programmaticFrame = null;
    }
    this.expectedProgrammaticTop = null;
  }

  // Cancels any pending top-autoload suppression frame.
  private clearAutoloadFrame(): void {
    if (this.autoloadFrame !== null) {
      this.port.cancelAnimationFrame(this.autoloadFrame);
      this.autoloadFrame = null;
    }
  }

  // Cancels any pending search-match target centering frame.
  private clearSearchJumpFrame(): void {
    if (this.searchJumpFrame !== null) {
      this.port.cancelAnimationFrame(this.searchJumpFrame);
      this.searchJumpFrame = null;
    }
  }

  // Cancels any armed anchored-turn highlight dismissal timer.
  private clearAnchorTimer(): void {
    if (this.anchorClearTimer !== null) {
      this.port.clearTimeout(this.anchorClearTimer);
      this.anchorClearTimer = null;
    }
  }
}
