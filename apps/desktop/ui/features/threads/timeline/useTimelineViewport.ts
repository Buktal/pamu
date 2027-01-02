/**
 * React viewport hook connecting `ConversationTimeline` to `@tanstack/react-virtual`,
 * `TimelineViewportController`, ResizeObservers, turn-navigator scroll tracking, and search highlight sync.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { prefersReducedMotion } from "@/components/motion";
import { threadViewMemory } from "@/features/threads/threadViewMemory";
import { isImeComposing } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import {
  buildTurnNavigatorItems,
  shouldShowTurnNavigator,
  type TurnNavigatorItem,
} from "./TurnNavigatorRail";
import {
  createDomTimelineViewportPort,
  escapeAttrValue,
  readTimelineElementHeight,
  reconcileMountedFrozenRows,
  TIMELINE_ROW_KEY_ATTR,
} from "./timelineDomPort";
import {
  partitionTimelineRows,
  type TimelineRow,
  type TimelineSearchMatch,
} from "./timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  timelineRowHeightCache,
} from "./timelineRowHeightCache";
import {
  type LiveTailRowMeasurement,
  TimelineViewportController,
} from "./timelineViewportController";
import { useTimelineSearchSync } from "./useTimelineSearchSync";

// Summarizes one per-turn timeline row's streaming content footprint.
function computeRowContentLength(row: TimelineRow | undefined): number {
  if (!row) return 0;
  return (
    (row.showUserRow ? row.turn.prompt.length : 0) +
    row.presentation.contentLength
  );
}

// Collects rendered live-tail row heights so freeze transitions reuse exact measured sizes.
function measureLiveTailRows(
  tailNode: HTMLDivElement,
): LiveTailRowMeasurement[] {
  const rowElements = tailNode.querySelectorAll<HTMLElement>(
    `[data-live-tail='true'][${TIMELINE_ROW_KEY_ATTR}]`,
  );
  const measurements: LiveTailRowMeasurement[] = [];
  for (const element of rowElements) {
    const key = element.getAttribute(TIMELINE_ROW_KEY_ATTR);
    const height = element.getBoundingClientRect().height;
    if (key && height > 0) {
      measurements.push({ key, height });
    }
  }
  return measurements;
}

// Resolves which turn-navigator item is currently anchored near the top of the scroll container.
export function findActiveNavIndexInViewport(
  scrollContainer: HTMLElement,
  frozenContainer: HTMLElement | null,
  liveTailContainer: HTMLElement | null,
  navIndexByRowKey: ReadonlyMap<string, number>,
): number {
  if (navIndexByRowKey.size === 0) return -1;
  const containerTop = scrollContainer.getBoundingClientRect().top + 96;
  let bestIndex = -1;
  for (const container of [frozenContainer, liveTailContainer]) {
    if (!container) continue;
    for (let i = 0; i < container.children.length; i += 1) {
      const rowEl = container.children[i];
      if (!rowEl) continue;
      const rowKey = rowEl.getAttribute(TIMELINE_ROW_KEY_ATTR);
      if (!rowKey) continue;
      const navIndex = navIndexByRowKey.get(rowKey);
      if (navIndex === undefined) continue;
      if (rowEl.getBoundingClientRect().top <= containerTop) {
        bestIndex = navIndex;
      } else {
        return bestIndex === -1 ? navIndex : bestIndex;
      }
    }
  }
  return bestIndex;
}

// Returns a referentially stable array of frozen row keys when the ordered key sequence is unchanged.
function useStableFrozenRowKeys(
  frozenRows: readonly TimelineRow[],
): readonly string[] {
  const prevKeysRef = useRef<readonly string[]>([]);
  return useMemo(() => {
    const prev = prevKeysRef.current;
    if (
      prev.length === frozenRows.length &&
      frozenRows.every((row, index) => row.key === prev[index])
    ) {
      return prev;
    }
    const next = frozenRows.map((row) => row.key);
    prevKeysRef.current = next;
    return next;
  }, [frozenRows]);
}

// Attaches outer scroll-container width tracking, content-column resize remeasurement, and live-tail observers.
function useTimelineDomObservers(params: {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  liveTailRef: RefObject<HTMLDivElement | null>;
  frozenCount: number;
  controller: TimelineViewportController;
  liveTailCount: number;
  onWidthChange: (width: number) => void;
}) {
  const {
    scrollContainerRef,
    frozenHistoryRef,
    liveTailRef,
    frozenCount,
    controller,
    liveTailCount,
    onWidthChange,
  } = params;

  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!node) {
      return () => controller.cancelPendingWork();
    }
    const onKeyDown = (event: KeyboardEvent) =>
      controller.handleKeyDown(event.key, isImeComposing(event));
    const onScrollEnd = () => controller.completeManualNavigationScroll();
    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("scrollend", onScrollEnd);

    const syncWidth = (width: number) => {
      onWidthChange(Math.round(width));
    };
    syncWidth(node.clientWidth);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        syncWidth(entries[0]?.contentRect.width ?? node.clientWidth);
      });
      observer.observe(node);
    }

    return () => {
      node.removeEventListener("keydown", onKeyDown);
      node.removeEventListener("scrollend", onScrollEnd);
      observer?.disconnect();
      controller.cancelPendingWork();
    };
  }, [controller, onWidthChange, scrollContainerRef]);

  // Observe the max-w-4xl frozen content column so outer side-pane toggles above 896px never clear measurements.
  const hasFrozenRows = frozenCount > 0;
  useEffect(() => {
    const frozenNode = frozenHistoryRef.current;
    if (!frozenNode || !hasFrozenRows) return;
    controller.handleViewportResize(frozenNode.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      controller.handleViewportResize(
        entries[0]?.contentRect.width ?? frozenNode.clientWidth,
      );
    });
    observer.observe(frozenNode);
    return () => observer.disconnect();
  }, [controller, frozenHistoryRef, hasFrozenRows]);

  useEffect(() => {
    const tailNode = liveTailRef.current;
    if (
      !tailNode ||
      liveTailCount === 0 ||
      typeof ResizeObserver === "undefined"
    ) {
      return;
    }
    const syncTailHeights = () => {
      controller.handleLiveTailResize(measureLiveTailRows(tailNode));
    };
    syncTailHeights();
    const observer = new ResizeObserver(syncTailHeights);
    observer.observe(tailNode);
    return () => observer.disconnect();
  }, [controller, liveTailCount, liveTailRef]);
}

interface UseTimelineViewportParams {
  threadId: string;
  rows: readonly TimelineRow[];
  searchQuery: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
  hasMoreHistory: boolean;
  loadingOlder: boolean;
  anchoredTurnId: string | null;
  anchorNonce: number;
  onClearAnchoredTurn?: () => void;
  onLoadOlderHistory?: () => void;
}

// Subscribes to typography/wrap preferences to invalidate row height cache and reconcile frozen rows.
function useTimelineTypographySync(params: {
  controller: TimelineViewportController;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>;
  frozenRowKeys: readonly string[];
  virtualWindowKey: string;
  containerWidth: number;
}) {
  const {
    controller,
    frozenHistoryRef,
    virtualizer,
    frozenRowKeys,
    virtualWindowKey,
    containerWidth,
  } = params;
  const uiFontSize = useSettingsStore((state) => state.settings.uiFontSize);
  const uiFontFamily = useSettingsStore((state) => state.settings.uiFontFamily);
  const codeFontSize = useSettingsStore((state) => state.settings.codeFontSize);
  const codeFontFamily = useSettingsStore(
    (state) => state.settings.codeFontFamily,
  );
  const codeWordWrap = useSettingsStore((state) => state.settings.codeWordWrap);

  useLayoutEffect(() => {
    const typographyKey = `${uiFontSize}:${codeFontSize}:${uiFontFamily ?? ""}:${codeFontFamily ?? ""}:${codeWordWrap ? 1 : 0}`;
    if (timelineRowHeightCache.syncTypographyKey(typographyKey)) {
      controller.handleTypographyResize();
    }
  }, [
    codeFontFamily,
    codeFontSize,
    codeWordWrap,
    controller,
    uiFontFamily,
    uiFontSize,
  ]);

  useLayoutEffect(() => {
    void frozenRowKeys;
    void virtualWindowKey;
    void uiFontSize;
    void uiFontFamily;
    void codeFontSize;
    void codeFontFamily;
    void codeWordWrap;
    void containerWidth;
    const container = frozenHistoryRef.current;
    if (!container) return;
    reconcileMountedFrozenRows(container, virtualizer, timelineRowHeightCache);
  }, [
    codeFontFamily,
    codeFontSize,
    codeWordWrap,
    containerWidth,
    frozenHistoryRef,
    frozenRowKeys,
    uiFontFamily,
    uiFontSize,
    virtualWindowKey,
    virtualizer,
  ]);
}

// Synchronizes virtualizer layout, anchored turns, and DOM ResizeObservers with `TimelineViewportController`.
function useTimelineControllerSync(params: {
  threadId: string;
  rows: readonly TimelineRow[];
  frozenRows: readonly TimelineRow[];
  liveTailCount: number;
  virtualWindowKey: string;
  containerWidth: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  liveTailRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>;
  virtualizerRef: RefObject<
    ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>
  >;
  controller: TimelineViewportController;
  anchoredTurnId: string | null;
  anchorNonce: number;
  setPinnedToBottom: (pinned: boolean) => void;
  setContainerWidth: React.Dispatch<React.SetStateAction<number>>;
  syncHighlightsNow: () => void;
  onClearAnchoredTurn?: () => void;
  onLoadOlderHistory?: () => void;
}) {
  const {
    threadId,
    rows,
    frozenRows,
    liveTailCount,
    virtualWindowKey,
    containerWidth,
    scrollContainerRef,
    frozenHistoryRef,
    liveTailRef,
    virtualizer,
    virtualizerRef,
    controller,
    anchoredTurnId,
    anchorNonce,
    setPinnedToBottom,
    setContainerWidth,
    syncHighlightsNow,
    onClearAnchoredTurn,
    onLoadOlderHistory,
  } = params;
  const totalSize = virtualizer.getTotalSize();
  const frozenRowKeys = useStableFrozenRowKeys(frozenRows);
  const lastRow = rows[rows.length - 1];
  const tailSignature = `${lastRow?.key ?? ""}:${computeRowContentLength(lastRow)}:${lastRow?.status ?? ""}`;

  useLayoutEffect(() => {
    virtualizerRef.current = virtualizer;
    controller.setCallbacks({
      onPinnedChange: setPinnedToBottom,
      onClearAnchoredTurn,
      onLoadOlderHistory,
      onSyncSearchHighlights: syncHighlightsNow,
    });
    controller.syncLayout({
      threadId,
      frozenRowKeys,
      totalSize,
      rowCount: rows.length,
      tailSignature,
      isStreaming: liveTailCount > 0,
    });
  }, [
    controller,
    frozenRowKeys,
    liveTailCount,
    onClearAnchoredTurn,
    onLoadOlderHistory,
    rows.length,
    setPinnedToBottom,
    syncHighlightsNow,
    tailSignature,
    threadId,
    totalSize,
    virtualizer,
    virtualizerRef,
  ]);

  useTimelineTypographySync({
    controller,
    frozenHistoryRef,
    virtualizer,
    frozenRowKeys,
    virtualWindowKey,
    containerWidth,
  });

  useEffect(() => {
    controller.syncAnchoredTurn({
      anchoredTurnId,
      anchorNonce,
      rows,
      frozenCount: frozenRows.length,
    });
  }, [anchorNonce, anchoredTurnId, controller, frozenRows.length, rows]);

  const handleWidthChange = useCallback(
    (rounded: number) => {
      setContainerWidth((prev) => (prev === rounded ? prev : rounded));
    },
    [setContainerWidth],
  );

  useTimelineDomObservers({
    scrollContainerRef,
    frozenHistoryRef,
    liveTailRef,
    frozenCount: frozenRows.length,
    controller,
    liveTailCount,
    onWidthChange: handleWidthChange,
  });
}

// Tracks the active turn navigator indicator and dispatches smooth or instant jumps to selected user turns.
function useTurnNavigatorState({
  navItems,
  showTurnNavigator,
  pinnedToBottom,
  frozenCount,
  controller,
  virtualizer,
  scrollContainerRef,
  frozenHistoryRef,
  liveTailRef,
}: {
  navItems: readonly TurnNavigatorItem[];
  showTurnNavigator: boolean;
  pinnedToBottom: boolean;
  frozenCount: number;
  controller: TimelineViewportController;
  virtualizer: ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  liveTailRef: RefObject<HTMLDivElement | null>;
}) {
  const [activeNavIndex, setActiveNavIndex] = useState(0);
  const wasTurnNavigatorVisibleRef = useRef(showTurnNavigator);

  const navIndexByRowKey = useMemo(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < navItems.length; index += 1) {
      const item = navItems[index];
      if (item) {
        map.set(item.rowKey, index);
      }
    }
    return map;
  }, [navItems]);

  useEffect(() => {
    if (pinnedToBottom && navItems.length > 0) {
      setActiveNavIndex(navItems.length - 1);
    }
  }, [navItems.length, pinnedToBottom]);

  const handleSelectNavTurn = useCallback(
    (item: TurnNavigatorItem, navIndex: number) => {
      setActiveNavIndex(navIndex);
      const isFrozen = item.rowIndex < frozenCount;
      const useSmooth = !isFrozen && !prefersReducedMotion();
      controller.runManualNavigationScroll(() => {
        if (isFrozen) {
          virtualizer.scrollToIndex(item.rowIndex, {
            align: "start",
            behavior: "auto",
          });
          return;
        }
        scrollContainerRef.current
          ?.querySelector<HTMLElement>(
            `[${TIMELINE_ROW_KEY_ATTR}="${escapeAttrValue(item.rowKey)}"]`,
          )
          ?.scrollIntoView({
            block: "start",
            behavior: useSmooth ? "smooth" : "instant",
          });
      }, useSmooth);
    },
    [controller, frozenCount, scrollContainerRef, virtualizer],
  );

  const syncActiveNavFromViewport = useCallback(() => {
    if (!showTurnNavigator || !scrollContainerRef.current) return;
    const bestIndex = findActiveNavIndexInViewport(
      scrollContainerRef.current,
      frozenHistoryRef.current,
      liveTailRef.current,
      navIndexByRowKey,
    );
    if (bestIndex >= 0) {
      setActiveNavIndex((prev) => (prev === bestIndex ? prev : bestIndex));
    }
  }, [
    frozenHistoryRef,
    liveTailRef,
    navIndexByRowKey,
    scrollContainerRef,
    showTurnNavigator,
  ]);

  useEffect(() => {
    const wasVisible = wasTurnNavigatorVisibleRef.current;
    wasTurnNavigatorVisibleRef.current = showTurnNavigator;
    if (!wasVisible && showTurnNavigator && !pinnedToBottom) {
      syncActiveNavFromViewport();
    }
  }, [pinnedToBottom, showTurnNavigator, syncActiveNavFromViewport]);

  return { activeNavIndex, handleSelectNavTurn, syncActiveNavFromViewport };
}

// Instantiates the row-height-cached direct-DOM virtualizer over frozen historical timeline rows.
function useFrozenTimelineVirtualizer(
  frozenRows: readonly TimelineRow[],
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  controllerRef: RefObject<TimelineViewportController | null>,
) {
  return useVirtualizer({
    count: frozenRows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => frozenRows[index]?.key ?? index,
    estimateSize: (index) =>
      timelineRowHeightCache.estimate(
        frozenRows[index]?.key,
        DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
      ),
    overscan: 6,
    directDomUpdates: true,
    directDomUpdatesMode: "transform",
    onChange: (instance) => {
      controllerRef.current?.handleVirtualLayoutChange(
        instance.getTotalSize(),
        instance.options.count,
      );
    },
    measureElement: (element, entry) => {
      const measured = readTimelineElementHeight(element, entry);
      const rowKey = element.getAttribute(TIMELINE_ROW_KEY_ATTR);
      if (rowKey && measured > 0) timelineRowHeightCache.set(rowKey, measured);
      return measured;
    },
  });
}

// Throttles scroll notifications with requestAnimationFrame and cancels any pending frame on unmount.
function useRafTimelineScrollHandler(params: {
  controller: TimelineViewportController;
  syncActiveNavFromViewport: () => void;
  hasMoreHistory: boolean;
  loadingOlder: boolean;
  hasAnchoredTurn: boolean;
}) {
  const scrollRafRef = useRef<number | null>(null);
  const latestScrollParamsRef = useRef({
    hasMoreHistory: params.hasMoreHistory,
    loadingOlder: params.loadingOlder,
    hasAnchoredTurn: params.hasAnchoredTurn,
  });
  latestScrollParamsRef.current = {
    hasMoreHistory: params.hasMoreHistory,
    loadingOlder: params.loadingOlder,
    hasAnchoredTurn: params.hasAnchoredTurn,
  };

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    },
    [],
  );

  return useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      params.controller.handleScroll(latestScrollParamsRef.current);
      params.syncActiveNavFromViewport();
    });
  }, [params.controller, params.syncActiveNavFromViewport]);
}

// Wires the direct-DOM frozen virtualizer, singleton viewport controller, and combined container ref.
function useTimelineVirtualizerAndController(params: {
  threadId: string;
  frozenRows: readonly TimelineRow[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  setPinnedToBottom: (pinned: boolean) => void;
}) {
  const {
    threadId,
    frozenRows,
    scrollContainerRef,
    frozenHistoryRef,
    setPinnedToBottom,
  } = params;
  const controllerRef = useRef<TimelineViewportController | null>(null);
  const virtualizer = useFrozenTimelineVirtualizer(
    frozenRows,
    scrollContainerRef,
    controllerRef,
  );
  const virtualizerRef = useRef(virtualizer);
  if (!controllerRef.current) {
    controllerRef.current = new TimelineViewportController({
      port: createDomTimelineViewportPort(
        scrollContainerRef,
        frozenHistoryRef,
        virtualizerRef,
        timelineRowHeightCache,
      ),
      memory: threadViewMemory,
      heightCache: timelineRowHeightCache,
      initialThreadId: threadId,
      onPinnedChange: setPinnedToBottom,
    });
  }
  const controller = controllerRef.current;
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) =>
    controller.shouldAdjustScrollForItemSizeChange(
      item.end,
      virtualizer.scrollOffset ?? scrollContainerRef.current?.scrollTop ?? 0,
    );
  const setFrozenHistoryElement = useCallback(
    (node: HTMLDivElement | null) => {
      frozenHistoryRef.current = node;
      virtualizer.containerRef(node);
    },
    [frozenHistoryRef, virtualizer],
  );
  return { virtualizer, virtualizerRef, controller, setFrozenHistoryElement };
}

// Coordinates partitioned timeline virtualization, scroll pinning, anchoring, search sync, and turn navigation.
export function useTimelineViewport(params: UseTimelineViewportParams) {
  const { threadId, rows } = params;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const frozenHistoryRef = useRef<HTMLDivElement | null>(null);
  const liveTailRef = useRef<HTMLDivElement | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [containerWidth, setContainerWidth] = useState(0);

  const { frozenRows, liveTailRows } = useMemo(
    () => partitionTimelineRows(rows),
    [rows],
  );
  const navItems = useMemo(() => buildTurnNavigatorItems(rows), [rows]);
  const showTurnNavigator = shouldShowTurnNavigator(
    navItems.length,
    containerWidth,
  );
  const { virtualizer, virtualizerRef, controller, setFrozenHistoryElement } =
    useTimelineVirtualizerAndController({
      threadId,
      frozenRows,
      scrollContainerRef,
      frozenHistoryRef,
      setPinnedToBottom,
    });
  const virtualItems = virtualizer.getVirtualItems();
  const virtualWindowKey = virtualItems.map((item) => item.index).join(",");
  const { showMarkdownFallbackRing, syncHighlightsNow } = useTimelineSearchSync(
    {
      scrollContainerRef,
      controller,
      frozenCount: frozenRows.length,
      rows,
      liveTailCount: liveTailRows.length,
      virtualWindowKey,
      searchQuery: params.searchQuery,
      matches: params.matches,
      activeMatchIndex: params.activeMatchIndex,
      jumpNonce: params.jumpNonce,
    },
  );
  useTimelineControllerSync({
    threadId,
    rows,
    frozenRows,
    liveTailCount: liveTailRows.length,
    virtualWindowKey,
    containerWidth,
    scrollContainerRef,
    frozenHistoryRef,
    liveTailRef,
    virtualizer,
    virtualizerRef,
    controller,
    anchoredTurnId: params.anchoredTurnId,
    anchorNonce: params.anchorNonce,
    setPinnedToBottom,
    setContainerWidth,
    syncHighlightsNow,
    onClearAnchoredTurn: params.onClearAnchoredTurn,
    onLoadOlderHistory: params.onLoadOlderHistory,
  });
  const { activeNavIndex, handleSelectNavTurn, syncActiveNavFromViewport } =
    useTurnNavigatorState({
      navItems,
      showTurnNavigator,
      pinnedToBottom,
      frozenCount: frozenRows.length,
      controller,
      virtualizer,
      scrollContainerRef,
      frozenHistoryRef,
      liveTailRef,
    });
  const handleScroll = useRafTimelineScrollHandler({
    controller,
    syncActiveNavFromViewport,
    hasMoreHistory: params.hasMoreHistory,
    loadingOlder: params.loadingOlder,
    hasAnchoredTurn: params.anchoredTurnId !== null,
  });
  return {
    scrollContainerRef,
    setFrozenHistoryElement,
    liveTailRef,
    pinnedToBottom,
    frozenRows,
    liveTailRows,
    navItems,
    showTurnNavigator,
    activeNavIndex,
    virtualizer,
    virtualItems,
    showMarkdownFallbackRing,
    scrollToBottom: useCallback(
      () => controller.scrollToBottom(),
      [controller],
    ),
    handlePointerDown: useCallback(
      () => controller.markUserInteraction(),
      [controller],
    ),
    handleWheel: (event: React.WheelEvent<HTMLDivElement>) =>
      controller.handleWheel(event.deltaY),
    handleScroll,
    handleSelectNavTurn,
  };
}
