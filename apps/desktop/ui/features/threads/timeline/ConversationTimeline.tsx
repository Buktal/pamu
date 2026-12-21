/**
 * Thin React shell for the partitioned conversation timeline over `TimelineViewportController`.
 * Renders frozen historical turns inside `@tanstack/react-virtual` with shared row-height caching
 * and mounts the active streaming tail turn in normal flow outside virtualization.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import { ArrowDown } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { prefersReducedMotion } from "@/components/motion";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import type { ThreadForkContext } from "@/features/threads/fork";
import { threadViewMemory } from "@/features/threads/threadViewMemory";
import type { SubagentRowControls } from "@/features/threads/turn/SubagentSummaryRow";
import {
  AssistantMessageRow,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import { isImeComposing } from "@/lib/shortcuts";
import {
  ThreadHistoryBottomBar,
  ThreadHistoryTopBar,
} from "./ThreadHistoryControls";
import {
  buildTurnNavigatorItems,
  shouldShowTurnNavigator,
  type TurnNavigatorItem,
  TurnNavigatorRail,
} from "./TurnNavigatorRail";
import {
  createDomTimelineViewportPort,
  escapeAttrValue,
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

interface ConversationTimelineProps {
  threadId: string;
  rows: readonly TimelineRow[];
  isStreaming: boolean;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  searchQuery: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
  loadedTurnCount?: number;
  totalTurnCount?: number;
  hasMoreHistory?: boolean;
  hasNewerHistory?: boolean;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  historyError?: string | null;
  anchoredTurnId?: string | null;
  anchorNonce?: number;
  onClearAnchoredTurn?: () => void;
  onLoadOlderHistory?: () => void;
  onLoadNewerHistory?: () => void;
  onJumpToLatestHistory?: () => void;
  checkpointRestoreContext?: CheckpointRestoreContext;
  cancellingCompaction?: boolean;
  onCancelCompaction?: () => void;
  subagentControls?: SubagentRowControls;
  forkContext?: ThreadForkContext;
  onEditAndResend?: (prompt: string) => void;
}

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

// Partitioned conversation message stage delegating scroll, anchoring, and jump state to TimelineViewportController.
export function ConversationTimeline({
  threadId,
  rows,
  isStreaming,
  retryDisabled,
  onRetryTurn,
  searchQuery,
  matches,
  activeMatchIndex,
  jumpNonce,
  loadedTurnCount = 0,
  totalTurnCount = 0,
  hasMoreHistory = false,
  hasNewerHistory = false,
  loadingOlder = false,
  loadingNewer = false,
  historyError = null,
  anchoredTurnId = null,
  anchorNonce = 0,
  onClearAnchoredTurn,
  onLoadOlderHistory,
  onLoadNewerHistory,
  onJumpToLatestHistory,
  checkpointRestoreContext,
  cancellingCompaction = false,
  onCancelCompaction,
  subagentControls,
  forkContext,
  onEditAndResend,
}: ConversationTimelineProps) {
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const liveTailRef = useRef<HTMLDivElement | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [containerWidth, setContainerWidth] = useState(0);
  const [activeNavIndex, setActiveNavIndex] = useState(0);

  const { frozenRows, liveTailRows } = useMemo(
    () => partitionTimelineRows(rows),
    [rows],
  );
  const navItems = useMemo(() => buildTurnNavigatorItems(rows), [rows]);
  const showTurnNavigator = shouldShowTurnNavigator(
    navItems.length,
    containerWidth,
  );

  // Index search matches by global rowIndex so both frozen and live-tail rows render highlights in O(matches-in-row).
  const matchesByRow = useMemo(() => {
    const map = new Map<number, TimelineSearchMatch[]>();
    for (const match of matches) {
      const bucket = map.get(match.rowIndex);
      if (bucket) {
        bucket.push(match);
      } else {
        map.set(match.rowIndex, [match]);
      }
    }
    return map;
  }, [matches]);

  const virtualizer = useVirtualizer({
    count: frozenRows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => frozenRows[index]?.key ?? index,
    estimateSize: (index) =>
      timelineRowHeightCache.estimate(
        frozenRows[index]?.key,
        DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
      ),
    overscan: 6,
    measureElement: (element) => {
      const measured = element.getBoundingClientRect().height;
      const rowKey = element.getAttribute(TIMELINE_ROW_KEY_ATTR);
      if (rowKey && measured > 0) {
        timelineRowHeightCache.set(rowKey, measured);
      }
      return measured;
    },
  });

  const virtualizerRef = useRef(virtualizer);

  const controllerRef = useRef<TimelineViewportController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new TimelineViewportController({
      port: createDomTimelineViewportPort(scrollContainerRef, virtualizerRef),
      memory: threadViewMemory,
      heightCache: timelineRowHeightCache,
      initialThreadId: threadId,
      onPinnedChange: setPinnedToBottom,
    });
  }
  const controller = controllerRef.current;

  const totalSize = virtualizer.getTotalSize();
  const virtualItems = virtualizer.getVirtualItems();
  const virtualWindowKey = virtualItems.map((item) => item.index).join(",");
  const frozenRowKeys = useMemo(
    () => frozenRows.map((row) => row.key),
    [frozenRows],
  );
  const liveTailCount = liveTailRows.length;

  const { showMarkdownFallbackRing, syncHighlightsNow } = useTimelineSearchSync(
    {
      scrollContainerRef,
      controller,
      frozenCount: frozenRows.length,
      rows,
      liveTailCount,
      virtualWindowKey,
      searchQuery,
      matches,
      activeMatchIndex,
      jumpNonce,
    },
  );

  const lastRow = rows[rows.length - 1];
  const tailSignature = `${lastRow?.key ?? ""}:${computeRowContentLength(lastRow)}:${lastRow?.status ?? ""}`;

  // Synchronizes virtualizer ref, controller callbacks, and viewport layout inside useLayoutEffect.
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
    });
  }, [
    controller,
    frozenRowKeys,
    onClearAnchoredTurn,
    onLoadOlderHistory,
    rows.length,
    syncHighlightsNow,
    tailSignature,
    threadId,
    totalSize,
    virtualizer,
  ]);

  // Centers the viewport on an anchor-loaded turn and arms highlight auto-dismissal.
  useEffect(() => {
    controller.syncAnchoredTurn({
      anchoredTurnId,
      anchorNonce,
      rows,
      frozenCount: frozenRows.length,
    });
  }, [anchorNonce, anchoredTurnId, controller, frozenRows.length, rows]);

  // Connects viewport width ResizeObserver, upward keyboard unpinning, and unmount work cancellation.
  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!node) {
      return () => controller.cancelPendingWork();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      controller.handleKeyDown(event.key, isImeComposing(event));
    };
    const onScrollEnd = () => {
      controller.completeManualNavigationScroll();
    };
    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("scrollend", onScrollEnd);

    const syncWidth = (width: number) => {
      controller.handleViewportResize(width);
      const rounded = Math.round(width);
      setContainerWidth((prev) => (prev === rounded ? prev : rounded));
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
  }, [controller]);

  // Tracks live-tail heights into timelineRowHeightCache and follows bottom while pinned.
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
  }, [controller, liveTailCount]);

  // Forwards manual scroll-to-bottom button clicks to the viewport controller.
  const scrollToBottom = useCallback(() => {
    controller.scrollToBottom();
  }, [controller]);

  // Forwards upward wheel gestures to break bottom pinning immediately.
  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    controller.handleWheel(event.deltaY);
  };

  // Keeps active turn indicator anchored on the latest turn when pinned to bottom.
  useEffect(() => {
    if (pinnedToBottom && navItems.length > 0) {
      setActiveNavIndex(navItems.length - 1);
    }
  }, [navItems.length, pinnedToBottom]);

  // Jumps smoothly (or instantly when reduced motion is preferred) to a user turn from the navigator rail.
  const handleSelectNavTurn = useCallback(
    (item: TurnNavigatorItem, navIndex: number) => {
      setActiveNavIndex(navIndex);
      const behavior: ScrollBehavior = prefersReducedMotion()
        ? "instant"
        : "smooth";
      controller.runManualNavigationScroll(() => {
        if (item.rowIndex < frozenRows.length) {
          virtualizer.scrollToIndex(item.rowIndex, {
            align: "start",
            behavior: behavior === "smooth" ? "smooth" : "auto",
          });
          return;
        }
        const container = scrollContainerRef.current;
        const targetEl = container?.querySelector<HTMLElement>(
          `[${TIMELINE_ROW_KEY_ATTR}="${escapeAttrValue(item.rowKey)}"]`,
        );
        targetEl?.scrollIntoView({ block: "start", behavior });
      }, behavior === "smooth");
    },
    [controller, frozenRows.length, virtualizer],
  );

  // Forwards scroll events to the controller for pin tracking, persistence, and top history autoload.
  const handleScroll = () => {
    controller.handleScroll({
      hasMoreHistory,
      loadingOlder,
      hasAnchoredTurn: anchoredTurnId !== null,
    });
    if (navItems.length < 2) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const containerTop = container.getBoundingClientRect().top + 96;
    let bestIndex = -1;
    for (let index = 0; index < navItems.length; index += 1) {
      const item = navItems[index];
      if (!item) continue;
      const rowEl = container.querySelector<HTMLElement>(
        `[${TIMELINE_ROW_KEY_ATTR}="${escapeAttrValue(item.rowKey)}"]`,
      );
      if (!rowEl) continue;
      if (rowEl.getBoundingClientRect().top <= containerTop) {
        bestIndex = index;
      } else if (bestIndex === -1) {
        bestIndex = index;
        break;
      }
    }
    if (bestIndex >= 0) {
      setActiveNavIndex((prev) => (prev === bestIndex ? prev : bestIndex));
    }
  };

  // Renders one complete turn (optional user bubble + assistant response) as a single virtualized row.
  const renderTimelineRow = (row: TimelineRow, rowIndex: number) => {
    const rowMatches = matchesByRow.get(rowIndex) ?? [];
    const userMatches =
      rowMatches.length > 0
        ? rowMatches.filter((m) => m.targetKind === "user_prompt")
        : [];
    const assistantMatches =
      rowMatches.length > 0
        ? rowMatches.filter((m) => m.targetKind !== "user_prompt")
        : [];

    return (
      <div
        className={cn(
          "flex flex-col gap-5 pb-5",
          row.showUserRow ? "pt-14" : "pt-0",
        )}
      >
        {row.showUserRow && (
          <UserMessageRow
            threadId={threadId}
            turnId={row.turnId}
            text={row.turn.prompt}
            attachments={row.turn.attachments ?? []}
            references={row.turn.references}
            searchQuery={searchQuery}
            matches={userMatches}
            activeMatchIndex={activeMatchIndex}
            onEditAndResend={onEditAndResend}
          />
        )}
        <AssistantMessageRow
          threadId={threadId}
          turn={row.turn}
          hasPendingInteraction={row.hasPendingInteraction}
          presentation={row.presentation}
          canRetry={row.canRetry}
          retryDisabled={retryDisabled}
          onRetryTurn={onRetryTurn}
          matches={assistantMatches}
          activeMatchIndex={activeMatchIndex}
          showRowHighlightRing={showMarkdownFallbackRing}
          checkpointRestoreContext={checkpointRestoreContext}
          cancellingCompaction={cancellingCompaction}
          onCancelCompaction={onCancelCompaction}
          subagentControls={subagentControls}
          forkContext={forkContext}
        />
      </div>
    );
  };

  return (
    <div className="@container/conversation relative flex min-h-0 flex-1 flex-col">
      {showTurnNavigator && (
        <TurnNavigatorRail
          items={navItems}
          activeIndex={activeNavIndex}
          onSelectTurn={handleSelectNavTurn}
        />
      )}

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        data-testid="conversation-timeline"
        data-turn-navigator-visible={showTurnNavigator ? "true" : "false"}
        className="pamu-timeline-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable_both-edges]"
      >
        <div
          className={cn(
            "pamu-conversation-inset flex min-h-full flex-col",
            showTurnNavigator &&
              "@min-[800px]/conversation:[--conversation-inset:48px]",
          )}
        >
          {onLoadOlderHistory && (
            <ThreadHistoryTopBar
              loadedTurnCount={loadedTurnCount}
              totalTurnCount={totalTurnCount}
              hasMoreHistory={hasMoreHistory}
              loadingOlder={loadingOlder}
              historyError={historyError}
              onLoadOlder={onLoadOlderHistory}
            />
          )}

          {frozenRows.length > 0 && (
            <div
              data-testid="timeline-frozen-history"
              className="relative mx-auto w-full max-w-6xl"
              style={{ height: `${totalSize}px` }}
            >
              {virtualItems.map((virtualRow) => {
                const row = frozenRows[virtualRow.index];
                if (!row) return null;
                const isAnchored =
                  anchoredTurnId !== null && row.turnId === anchoredTurnId;
                return (
                  <div
                    key={row.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualRow.index}
                    data-row-key={row.key}
                    data-anchored-turn={isAnchored ? "true" : undefined}
                    className={cn(
                      "absolute top-0 left-0 w-full",
                      isAnchored && "rounded-xl ring-2 ring-ring",
                    )}
                    style={{
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    {renderTimelineRow(row, virtualRow.index)}
                  </div>
                );
              })}
            </div>
          )}

          {liveTailRows.length > 0 && (
            <div
              ref={liveTailRef}
              data-testid="timeline-live-tail"
              className="mx-auto flex w-full max-w-6xl flex-col"
            >
              {liveTailRows.map(({ row, rowIndex }) => {
                const isAnchored =
                  anchoredTurnId !== null && row.turnId === anchoredTurnId;
                return (
                  <div
                    key={row.key}
                    data-index={rowIndex}
                    data-row-key={row.key}
                    data-live-tail="true"
                    data-anchored-turn={isAnchored ? "true" : undefined}
                    className={cn(
                      "w-full",
                      isAnchored && "rounded-xl ring-2 ring-ring",
                    )}
                  >
                    {renderTimelineRow(row, rowIndex)}
                  </div>
                );
              })}
            </div>
          )}

          {onLoadNewerHistory && onJumpToLatestHistory && (
            <ThreadHistoryBottomBar
              hasNewerHistory={hasNewerHistory}
              loadingNewer={loadingNewer}
              onLoadNewer={onLoadNewerHistory}
              onJumpToLatest={onJumpToLatestHistory}
            />
          )}
        </div>
      </div>

      {!pinnedToBottom && rows.length > 0 && (
        <div className="pointer-events-none absolute right-0 bottom-4 left-0 z-20 flex justify-center">
          <Pressable
            type="button"
            data-testid="scroll-to-bottom-button"
            aria-label={
              isStreaming
                ? t("thread.scrollToBottomStreaming")
                : t("thread.scrollToBottom")
            }
            title={
              isStreaming
                ? t("thread.scrollToBottomStreaming")
                : t("thread.scrollToBottom")
            }
            onClick={scrollToBottom}
            className={cn(
              "pointer-events-auto relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border-[0.5px] border-input-border bg-input bg-clip-border text-foreground shadow-composer-soft backdrop-blur-md transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isStreaming && "pamu-scroll-to-bottom-streaming",
            )}
          >
            <ArrowDown className="size-4" />
          </Pressable>
        </div>
      )}
    </div>
  );
}
