/**
 * Virtualized left-edge turn navigator rail for multi-turn formal threads.
 * Appears when a thread has >= 2 real user turns and the conversation container is >= 800px wide,
 * rendering GPU scaleX distance-weighted ticks on hover/focus with per-tick HoverCard user + assistant previews.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import { clamp } from "es-toolkit";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isTurnStatusActive } from "@/agent/projection";
import { Pressable } from "@/components/Button";
import { ScrollFadeViewport } from "@/components/motion";
import { AppHoverCardContent } from "@/components/Overlays";
import { HoverCard, HoverCardTrigger } from "@/components/ui/hover-card";
import { extractAssistantTurnMarkdown } from "@/features/threads/submission/turnHistory";
import { formatPromptSelectionPreview } from "@/lib/selection-quotes";
import { escapeAttrValue } from "./timelineDomPort";
import type { TimelineRow } from "./timelineModel";

/** Minimum number of real user turns required to show the turn navigator rail. */
export const TURN_NAVIGATOR_MIN_TURNS = 2;

/** Minimum conversation container width in pixels required to show the turn navigator rail. */
export const TURN_NAVIGATOR_MIN_WIDTH_PX = 800;

/** Vertical center-to-center spacing in pixels between navigator ticks. */
export const TURN_NAVIGATOR_TICK_PITCH_PX = 10;

export interface TurnNavigatorItem {
  /** 1-based real user turn index shown in accessible labels. */
  userTurnNumber: number;
  /** 0-based index into the full timeline `rows` array. */
  rowIndex: number;
  rowKey: string;
  turnId: string;
  preview: string;
  assistantPreview: string;
  assistantPreviewKind: "text" | "running" | "empty";
  isRunning: boolean;
}

export interface TurnTickVisualState {
  colorTone: "focus" | "muted";
  opacity: number;
  scaleX: number;
}

// Extracts real user turns with compact user + assistant previews and live running flags.
export function buildTurnNavigatorItems(
  rows: readonly TimelineRow[],
): TurnNavigatorItem[] {
  const items: TurnNavigatorItem[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row?.showUserRow) continue;
    const compactUser = formatPromptSelectionPreview(
      row.turn.prompt,
      "compact",
    );
    const preview =
      compactUser.length > 140
        ? `${compactUser.slice(0, 139).trimEnd()}…`
        : compactUser;
    const isRunning = isTurnStatusActive(row.turn.status);
    const compactAssistant = extractAssistantTurnMarkdown(row.turn)
      .replace(/\s+/g, " ")
      .trim();
    const assistantPreviewKind: TurnNavigatorItem["assistantPreviewKind"] =
      compactAssistant.length > 0 ? "text" : isRunning ? "running" : "empty";
    const assistantPreview =
      compactAssistant.length > 180
        ? `${compactAssistant.slice(0, 179).trimEnd()}…`
        : compactAssistant;
    items.push({
      userTurnNumber: items.length + 1,
      rowIndex,
      rowKey: row.key,
      turnId: row.turnId,
      preview,
      assistantPreview,
      assistantPreviewKind,
      isRunning,
    });
  }
  return items;
}

// Evaluates the dual visibility threshold (>= 2 real user turns AND >= 800px container width).
export function shouldShowTurnNavigator(
  itemCount: number,
  containerWidth: number,
): boolean {
  return (
    itemCount >= TURN_NAVIGATOR_MIN_TURNS &&
    containerWidth >= TURN_NAVIGATOR_MIN_WIDTH_PX
  );
}

// Computes GPU scaleX mountain visual state around the hovered/focused tick (all flat at idle).
export function resolveTurnTickVisualState(
  distance: number | undefined,
): TurnTickVisualState {
  if (distance === undefined) {
    return { colorTone: "muted", opacity: 0.58, scaleX: 1 };
  }
  const abs = Math.abs(distance);
  if (abs === 0) return { colorTone: "focus", opacity: 1, scaleX: 3 };
  if (abs === 1) return { colorTone: "muted", opacity: 0.86, scaleX: 2.55 };
  if (abs === 2) return { colorTone: "muted", opacity: 0.72, scaleX: 1.875 };
  return { colorTone: "muted", opacity: 0.58, scaleX: 1 };
}

export interface TurnNavigatorRailProps {
  items: readonly TurnNavigatorItem[];
  activeIndex: number;
  onSelectTurn: (item: TurnNavigatorItem, navIndex: number) => void;
}

// Reconciles deferred keyboard focus once TanStack Virtual mounts the target tick.
function flushDeferredTickFocus(
  rail: HTMLDivElement | null,
  items: readonly TurnNavigatorItem[],
  pendingTurnId: string | null,
): string | null {
  if (!pendingTurnId || !rail) return pendingTurnId;
  if (!items.some((item) => item.turnId === pendingTurnId)) return null;
  const active = document.activeElement;
  if (active && active !== document.body && !rail.contains(active)) return null;
  const target = rail.querySelector<HTMLButtonElement>(
    `[data-turn-id="${escapeAttrValue(pendingTurnId)}"]`,
  );
  if (!target) return pendingTurnId;
  if (document.activeElement !== target) {
    target.focus({ preventScroll: true });
  }
  return null;
}

// Focuses a mounted tick or queues its ID until TanStack Virtual renders the row.
function focusOrQueueTick(
  rail: HTMLDivElement | null,
  turnId: string,
  pendingFocusTurnIdRef: React.RefObject<string | null>,
): void {
  const target = rail?.querySelector<HTMLButtonElement>(
    `[data-turn-id="${escapeAttrValue(turnId)}"]`,
  );
  if (target) {
    pendingFocusTurnIdRef.current = null;
    target.focus({ preventScroll: true });
  } else {
    pendingFocusTurnIdRef.current = turnId;
  }
}

// Renders one positioned navigator tick button with its HoverCard turn preview.
function TurnNavigatorTick({
  item,
  navIndex,
  startPx,
  isActive,
  tabStop,
  interactionIndex,
  onHover,
  onFocus,
  onBlur,
  onKeyDown,
  onSelect,
}: {
  item: TurnNavigatorItem;
  navIndex: number;
  startPx: number;
  isActive: boolean;
  tabStop: boolean;
  interactionIndex: number | null;
  onHover: (index: number) => void;
  onFocus: (index: number, turnId: string) => void;
  onBlur: (index: number) => void;
  onKeyDown: (
    event: React.KeyboardEvent<HTMLButtonElement>,
    navIndex: number,
  ) => void;
  onSelect: (item: TurnNavigatorItem, navIndex: number) => void;
}) {
  const { t } = useTranslation();
  const distance =
    interactionIndex !== null ? navIndex - interactionIndex : undefined;
  const visualState = resolveTurnTickVisualState(distance);
  const showScrollActiveColor = interactionIndex === null && isActive;
  const userPreview =
    item.preview ||
    t("thread.turnNavigatorEmptyPreview", { index: item.userTurnNumber });
  const assistantText =
    item.assistantPreviewKind === "text"
      ? item.assistantPreview
      : item.assistantPreviewKind === "running"
        ? t("thread.statusRunningHint")
        : t("thread.emptyResponse");

  return (
    <div
      className="absolute top-0 left-0 h-2.5 w-6"
      style={{ transform: `translateY(${startPx}px)` }}
    >
      <HoverCard>
        <HoverCardTrigger
          delay={120}
          closeDelay={80}
          render={
            <Pressable
              type="button"
              tabIndex={tabStop ? 0 : -1}
              data-testid="turn-navigator-tick"
              data-turn-id={item.turnId}
              data-active={isActive ? "true" : undefined}
              aria-current={isActive ? "step" : undefined}
              aria-label={t("thread.turnNavigatorItemAria", {
                index: item.userTurnNumber,
                preview: userPreview,
              })}
              onPointerEnter={() => onHover(navIndex)}
              onFocus={() => onFocus(navIndex, item.turnId)}
              onBlur={() => onBlur(navIndex)}
              onKeyDown={(event) => onKeyDown(event, navIndex)}
              onClick={() => onSelect(item, navIndex)}
              className="relative flex h-2.5 w-6 cursor-pointer items-center justify-start rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          }
        >
          <span className="pamu-turn-nav-enter block" aria-hidden="true">
            <span
              className={cn(
                "block h-0.5 w-2 origin-left rounded-full transition-[opacity,transform,background-color] duration-150 ease-out motion-reduce:transition-none",
                visualState.colorTone === "focus" || showScrollActiveColor
                  ? "bg-foreground"
                  : item.isRunning
                    ? "bg-info"
                    : "bg-subtle-foreground",
              )}
              style={{
                opacity: showScrollActiveColor
                  ? 0.9
                  : item.isRunning
                    ? Math.max(visualState.opacity, 0.72)
                    : visualState.opacity,
                transform: `scaleX(${visualState.scaleX})`,
              }}
            />
          </span>
        </HoverCardTrigger>

        <AppHoverCardContent
          side="right"
          align="start"
          sideOffset={8}
          data-testid="turn-navigator-preview"
          className="w-80 max-w-[calc(100vw-2rem)] border border-border bg-popover p-3 text-popover-foreground shadow-md"
        >
          <div className="space-y-1.5">
            <span className="block font-mono text-xs tabular-nums text-subtle-foreground">
              #{item.userTurnNumber}
            </span>
            <p className="m-0 line-clamp-2 whitespace-pre-line text-sm font-medium leading-snug text-foreground">
              {userPreview}
            </p>
            <p
              className={cn(
                "m-0 line-clamp-3 whitespace-pre-line text-sm leading-snug",
                item.assistantPreviewKind === "text"
                  ? "text-popover-foreground/80"
                  : "text-muted-foreground",
              )}
            >
              {assistantText}
            </p>
          </div>
        </AppHoverCardContent>
      </HoverCard>
    </div>
  );
}

// Renders the virtualized left-edge tick rail with hover mountain scaling and per-tick HoverCard previews.
export function TurnNavigatorRail({
  items,
  activeIndex,
  onSelectTurn,
}: TurnNavigatorRailProps) {
  const { t } = useTranslation();
  const railScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusTurnIdRef = useRef<string | null>(null);
  const [interactionIndex, setInteractionIndex] = useState<number | null>(null);
  const [focusedTurnId, setFocusedTurnId] = useState<string | null>(null);

  const clampedActive =
    items.length > 0 ? clamp(activeIndex, 0, items.length - 1) : 0;
  const focusedIdx = focusedTurnId
    ? items.findIndex((item) => item.turnId === focusedTurnId)
    : -1;
  const tabStopIndex = focusedIdx >= 0 ? focusedIdx : clampedActive;
  const tabStopTurnId = items[tabStopIndex]?.turnId ?? null;

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => railScrollRef.current,
    estimateSize: () => TURN_NAVIGATOR_TICK_PITCH_PX,
    overscan: 6,
  });

  useEffect(() => {
    if (items.length < TURN_NAVIGATOR_MIN_TURNS) return;
    virtualizer.scrollToIndex(clampedActive, { align: "auto" });
  }, [clampedActive, items.length, virtualizer]);

  const virtualRows = virtualizer.getVirtualItems();
  const virtualWindowKey = JSON.stringify(
    virtualRows.map((virtualRow) => items[virtualRow.index]?.turnId ?? ""),
  );

  // Flush deferred keyboard focus once TanStack Virtual mounts the scrolled-to tick.
  useEffect(() => {
    void virtualWindowKey;
    pendingFocusTurnIdRef.current = flushDeferredTickFocus(
      railScrollRef.current,
      items,
      pendingFocusTurnIdRef.current,
    );
  }, [items, virtualWindowKey]);

  const handleTickKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    navIndex: number,
  ) => {
    if (!railScrollRef.current || items.length === 0) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowDown") {
      nextIdx = Math.min(items.length - 1, navIndex + 1);
    } else if (event.key === "ArrowUp") {
      nextIdx = Math.max(0, navIndex - 1);
    } else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = items.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    const nextItem = items[nextIdx];
    if (!nextItem) return;
    setFocusedTurnId(nextItem.turnId);
    virtualizer.scrollToIndex(nextIdx, { align: "auto" });
    focusOrQueueTick(
      railScrollRef.current,
      nextItem.turnId,
      pendingFocusTurnIdRef,
    );
  };

  const handleRailContainerFocus = (
    event: React.FocusEvent<HTMLDivElement>,
  ) => {
    if (event.target !== event.currentTarget || !tabStopTurnId) return;
    virtualizer.scrollToIndex(tabStopIndex, { align: "auto" });
    focusOrQueueTick(
      railScrollRef.current,
      tabStopTurnId,
      pendingFocusTurnIdRef,
    );
  };

  if (items.length < TURN_NAVIGATOR_MIN_TURNS) return null;

  const renderedRows =
    virtualRows.length > 0
      ? virtualRows
      : items.map((_, index) => ({
          index,
          start: index * TURN_NAVIGATOR_TICK_PITCH_PX,
        }));
  const hasMountedTabStop = renderedRows.some(
    (virtualRow) => items[virtualRow.index]?.turnId === tabStopTurnId,
  );

  return (
    <nav
      aria-label={t("thread.turnNavigatorAria")}
      data-testid="turn-navigator-rail"
      className="pointer-events-none invisible absolute inset-y-0 left-3 z-10 w-6 -translate-x-2 opacity-0 transition-[opacity,transform,visibility] duration-150 ease-out motion-reduce:transition-none @min-[800px]/conversation:visible @min-[800px]/conversation:translate-x-0 @min-[800px]/conversation:opacity-100"
    >
      <ScrollFadeViewport
        ref={railScrollRef}
        hideScrollbar
        tabIndex={!hasMountedTabStop ? 0 : undefined}
        onFocus={handleRailContainerFocus}
        onPointerLeave={() => setInteractionIndex(null)}
        onScroll={() => setInteractionIndex(null)}
        className="pointer-events-auto absolute top-1/2 left-0 max-h-[calc(100%-6rem)] w-6 -translate-y-1/2 py-1"
      >
        <div
          className="relative w-6"
          style={{ height: `${items.length * TURN_NAVIGATOR_TICK_PITCH_PX}px` }}
        >
          {renderedRows.map((virtualRow) => {
            const item = items[virtualRow.index];
            if (!item) return null;
            return (
              <TurnNavigatorTick
                key={item.turnId}
                item={item}
                navIndex={virtualRow.index}
                startPx={virtualRow.start}
                isActive={virtualRow.index === clampedActive}
                tabStop={virtualRow.index === tabStopIndex}
                interactionIndex={interactionIndex}
                onHover={setInteractionIndex}
                onFocus={(idx, turnId) => {
                  setInteractionIndex(idx);
                  setFocusedTurnId(turnId);
                }}
                onBlur={(idx) =>
                  setInteractionIndex((current) =>
                    current === idx ? null : current,
                  )
                }
                onKeyDown={handleTickKeyDown}
                onSelect={onSelectTurn}
              />
            );
          })}
        </div>
      </ScrollFadeViewport>
    </nav>
  );
}
