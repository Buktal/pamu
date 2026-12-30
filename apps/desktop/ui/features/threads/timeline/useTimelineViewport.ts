/**
 * React viewport hook connecting `ConversationTimeline` to `@tanstack/react-virtual`,
 * `TimelineViewportController`, ResizeObservers, turn-navigator scroll tracking, and search highlight sync.
 */

import type { Turn } from "@pamu/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { threadProjectionStore } from "@/agent/projection";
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
  reconcileFrozenRowElementHeight,
  TIMELINE_ROW_KEY_ATTR,
} from "./timelineDomPort";
import {
  type LiveTailRowEntry,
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

// Extracts a ResizeObserver entry's rendered block height without forcing synchronous layout reflow when box sizes exist.
function readResizeObserverEntryHeight(entry: ResizeObserverEntry): number {
  const borderBox = Array.isArray(entry.borderBoxSize)
    ? entry.borderBoxSize[0]
    : entry.borderBoxSize;
  if (borderBox && borderBox.blockSize > 0) {
    return borderBox.blockSize;
  }
  if (entry.contentRect.height > 0) {
    return entry.contentRect.height;
  }
  return entry.target.getBoundingClientRect().height;
}

// Observes mounted frozen row wrappers via ResizeObserver and updates height cache and virtualizer sizes on >0.5px deltas.
function useFrozenRowResizeObserver(params: {
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  hasFrozenRows: boolean;
  mountedFrozenWindowKey: string;
  virtualizerRef: RefObject<
    ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>
  >;
}) {
  const {
    frozenHistoryRef,
    hasFrozenRows,
    mountedFrozenWindowKey,
    virtualizerRef,
  } = params;
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedElementsRef = useRef<Set<Element>>(new Set());

  useEffect(() => {
    if (!hasFrozenRows || typeof ResizeObserver === "undefined") {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedElementsRef.current.clear();
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const virtualizer = virtualizerRef.current;
      for (const entry of entries) {
        const height = readResizeObserverEntryHeight(entry);
        reconcileFrozenRowElementHeight(
          entry.target,
          height,
          virtualizer,
          timelineRowHeightCache,
        );
      }
    });
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) {
        observerRef.current = null;
      }
      observedElementsRef.current.clear();
    };
  }, [hasFrozenRows, virtualizerRef]);

  useEffect(() => {
    void mountedFrozenWindowKey;
    const observer = observerRef.current;
    const container = frozenHistoryRef.current;
    if (!observer || !container || !hasFrozenRows) return;

    const currentElements = new Set<Element>(
      container.querySelectorAll<HTMLElement>(":scope > [data-index]"),
    );
    const observed = observedElementsRef.current;
    for (const element of observed) {
      if (!currentElements.has(element)) {
        observer.unobserve(element);
        observed.delete(element);
      }
    }
    for (const element of currentElements) {
      if (!observed.has(element)) {
        observer.observe(element);
        observed.add(element);
      }
    }
  }, [frozenHistoryRef, hasFrozenRows, mountedFrozenWindowKey]);
}

// Subscribes directly to active live-tail Turn records in threadProjectionStore without re-rendering parent shells.
export function useLiveTailTurns(
  threadId: string,
  liveTailRows: readonly LiveTailRowEntry[],
): readonly (Turn | null)[] {
  const turnIds = useMemo(
    () => liveTailRows.map((entry) => entry.row.turnId),
    [liveTailRows],
  );
  const cacheRef = useRef<{
    threadId: string;
    turns: readonly (Turn | null)[];
  }>({ threadId: "", turns: [] });

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      threadProjectionStore.subscribe(onStoreChange),
    [],
  );

  const getSnapshot = useCallback((): readonly (Turn | null)[] => {
    const storeTurns =
      threadProjectionStore.getState().projections[threadId]?.snapshot?.turns;
    const nextTurns = turnIds.map((turnId) => {
      if (!storeTurns) return null;
      for (let i = storeTurns.length - 1; i >= 0; i -= 1) {
        const candidate = storeTurns[i];
        if (candidate?.id === turnId) return candidate;
      }
      return null;
    });
    const prev = cacheRef.current;
    if (
      prev.threadId === threadId &&
      prev.turns.length === nextTurns.length &&
      prev.turns.every((turn, index) => turn === nextTurns[index])
    ) {
      return prev.turns;
    }
    cacheRef.current = { threadId, turns: nextTurns };
    return nextTurns;
  }, [threadId, turnIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// Attaches outer scroll-container width tracking, content-column resize remeasurement, frozen-row observer, and live-tail observers.
function useTimelineDomObservers(params: {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  liveTailRef: RefObject<HTMLDivElement | null>;
  frozenCount: number;
  mountedFrozenWindowKey: string;
  virtualizerRef: RefObject<
    ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>
  >;
  controller: TimelineViewportController;
  liveTailCount: number;
  onWidthChange: (width: number) => void;
}) {
  const {
    scrollContainerRef,
    frozenHistoryRef,
    liveTailRef,
    frozenCount,
    mountedFrozenWindowKey,
    virtualizerRef,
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

  useFrozenRowResizeObserver({
    frozenHistoryRef,
    hasFrozenRows,
    mountedFrozenWindowKey,
    virtualizerRef,
  });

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

// Synchronizes virtualizer layout, anchored turns, and DOM ResizeObservers with `TimelineViewportController`.
function useTimelineControllerSync(params: {
  threadId: string;
  rows: readonly TimelineRow[];
  frozenRows: readonly TimelineRow[];
  liveTailCount: number;
  mountedFrozenWindowKey: string;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  frozenHistoryRef: RefObject<HTMLDivElement | null>;
  liveTailRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>;
  virtualizerRef: React.MutableRefObject<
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
    mountedFrozenWindowKey,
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
  const uiFontSize = useSettingsStore((state) => state.settings.uiFontSize);
  const codeFontSize = useSettingsStore((state) => state.settings.codeFontSize);
  const frozenRowKeys = useMemo(
    () => frozenRows.map((row) => row.key),
    [frozenRows],
  );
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

  // Invalidate cached row heights on UI or code font changes, including changes made while unmounted in Settings.
  useLayoutEffect(() => {
    if (
      timelineRowHeightCache.syncTypographyKey(`${uiFontSize}:${codeFontSize}`)
    ) {
      controller.handleTypographyResize();
    }
  }, [codeFontSize, controller, uiFontSize]);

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
    mountedFrozenWindowKey,
    virtualizerRef,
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
    measureElement: (element) => {
      const measured = element.getBoundingClientRect().height;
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
  const mountedFrozenWindowKey = virtualItems
    .map((item) => `${item.index}:${String(item.key)}`)
    .join(",");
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
    mountedFrozenWindowKey,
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
