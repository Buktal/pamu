/**
 * Left-edge distance-weighted turn navigator rail for multi-turn formal threads.
 * Appears only when a thread has at least 2 real user turns and the conversation container
 * is at least 800px wide, rendering a bounded virtual slice of weighted ticks with hover/focus
 * prompt previews and smooth/instant turn jumping.
 */

import { cn } from "cn";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import type { TimelineRow } from "./timelineModel";

/** Minimum number of real user turns required to show the turn navigator rail. */
export const TURN_NAVIGATOR_MIN_TURNS = 2;

/** Minimum conversation container width in pixels required to show the turn navigator rail. */
export const TURN_NAVIGATOR_MIN_WIDTH_PX = 800;

/** Maximum number of simultaneous tick buttons rendered in the rail window for long threads. */
export const MAX_VISIBLE_NAV_TICKS = 36;

export interface TurnNavigatorItem {
  /** 1-based real user turn index shown in previews and accessible labels. */
  userTurnNumber: number;
  /** 0-based index into the full timeline `rows` array. */
  rowIndex: number;
  rowKey: string;
  turnId: string;
  preview: string;
}

export interface TurnTickWeight {
  widthPx: number;
  opacity: number;
}

// Extracts real user turns (excluding synthetic/hidden-prompt rows) with compact single-line previews.
export function buildTurnNavigatorItems(
  rows: readonly TimelineRow[],
): TurnNavigatorItem[] {
  const items: TurnNavigatorItem[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row?.showUserRow) continue;
    const compact = row.turn.prompt.replace(/\s+/g, " ").trim();
    const preview =
      compact.length > 88 ? `${compact.slice(0, 87).trimEnd()}…` : compact;
    items.push({
      userTurnNumber: items.length + 1,
      rowIndex,
      rowKey: row.key,
      turnId: row.turnId,
      preview,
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

// Computes a bounded centered slice around the focused/active index for very long threads.
export function computeNavWindowSlice(
  total: number,
  focusIndex: number,
  maxVisible = MAX_VISIBLE_NAV_TICKS,
): { start: number; end: number } {
  if (total <= maxVisible) {
    return { start: 0, end: total };
  }
  const half = Math.floor(maxVisible / 2);
  let start = Math.max(0, focusIndex - half);
  let end = start + maxVisible;
  if (end > total) {
    end = total;
    start = Math.max(0, end - maxVisible);
  }
  return { start, end };
}

// Computes distance-weighted tick geometry so nearby ticks visually swell around the active or hovered turn.
export function computeTickWeight(distance: number): TurnTickWeight {
  const abs = Math.abs(distance);
  if (abs === 0) return { widthPx: 18, opacity: 1 };
  if (abs === 1) return { widthPx: 14, opacity: 0.72 };
  if (abs === 2) return { widthPx: 10, opacity: 0.48 };
  return { widthPx: 7, opacity: 0.3 };
}

export interface TurnNavigatorRailProps {
  items: readonly TurnNavigatorItem[];
  activeIndex: number;
  onSelectTurn: (item: TurnNavigatorItem, navIndex: number) => void;
}

// Renders the left-edge weighted tick rail with hover/focus prompt summary preview and click/keyboard jump.
export function TurnNavigatorRail({
  items,
  activeIndex,
  onSelectTurn,
}: TurnNavigatorRailProps) {
  const { t } = useTranslation();
  const previewTooltipId = useId();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);

  const clampedActive =
    items.length > 0 ? Math.max(0, Math.min(items.length - 1, activeIndex)) : 0;
  // Keep the visible window anchored to the active turn so hovering edge ticks never shifts ticks under the pointer.
  const { start, end } = computeNavWindowSlice(items.length, clampedActive);

  // Clears stale hover/focus indices whenever the active window or item list moves them out of view.
  useEffect(() => {
    setHoveredIndex((current) =>
      current !== null && current >= start && current < end ? current : null,
    );
    setFocusedIndex((current) =>
      current !== null && current >= start && current < end ? current : null,
    );
  }, [end, start]);

  if (items.length < TURN_NAVIGATOR_MIN_TURNS) {
    return null;
  }

  const boundedHovered =
    hoveredIndex !== null && hoveredIndex >= start && hoveredIndex < end
      ? hoveredIndex
      : null;
  const boundedFocused =
    focusedIndex !== null && focusedIndex >= start && focusedIndex < end
      ? focusedIndex
      : null;
  const previewIndex = boundedHovered ?? boundedFocused;
  const weightAnchor = previewIndex ?? clampedActive;
  const visibleSlice = items.slice(start, end);
  const previewItem =
    previewIndex !== null ? (items[previewIndex] ?? null) : null;

  return (
    <div className="pointer-events-none absolute top-0 bottom-0 left-2 z-10 flex w-8 items-center justify-center">
      <nav
        aria-label={t("thread.turnNavigatorAria")}
        data-testid="turn-navigator-rail"
        onMouseLeave={() => setHoveredIndex(null)}
        className="pamu-turn-nav-enter pointer-events-auto relative flex flex-col items-start gap-0.5 py-2"
      >
        {visibleSlice.map((item, sliceOffset) => {
          const navIndex = start + sliceOffset;
          const isActive = navIndex === clampedActive;
          const isPreviewed = navIndex === previewIndex;
          const weight = computeTickWeight(navIndex - weightAnchor);
          const previewLabel =
            item.preview ||
            t("thread.turnNavigatorEmptyPreview", {
              index: item.userTurnNumber,
            });

          return (
            <Pressable
              key={item.turnId}
              type="button"
              data-testid="turn-navigator-tick"
              data-turn-id={item.turnId}
              data-active={isActive ? "true" : undefined}
              aria-current={isActive ? "step" : undefined}
              aria-describedby={isPreviewed ? previewTooltipId : undefined}
              aria-label={t("thread.turnNavigatorItemAria", {
                index: item.userTurnNumber,
                preview: previewLabel,
              })}
              onMouseEnter={() => setHoveredIndex(navIndex)}
              onFocus={() => setFocusedIndex(navIndex)}
              onBlur={() =>
                setFocusedIndex((current) =>
                  current === navIndex ? null : current,
                )
              }
              onClick={() => onSelectTurn(item, navIndex)}
              className="group/tick flex h-3 w-7 cursor-pointer items-center rounded-sm px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "block h-0.5 rounded-full transition-[width,opacity,background-color] duration-150 ease-out motion-reduce:transition-none",
                  isActive || isPreviewed
                    ? "bg-foreground"
                    : "bg-muted-foreground group-hover/tick:bg-foreground",
                )}
                style={{
                  width: `${weight.widthPx}px`,
                  opacity: weight.opacity,
                }}
              />
            </Pressable>
          );
        })}

        {previewItem && (
          <div
            id={previewTooltipId}
            role="tooltip"
            data-testid="turn-navigator-preview"
            className="pointer-events-none absolute top-1/2 left-9 z-20 w-60 -translate-y-1/2 rounded-xl border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-composer-soft"
          >
            <div className="mb-0.5 font-mono text-xs text-muted-foreground tabular-nums">
              #{previewItem.userTurnNumber}
            </div>
            <p className="m-0 line-clamp-3 break-words text-sm text-foreground">
              {previewItem.preview ||
                t("thread.turnNavigatorEmptyPreview", {
                  index: previewItem.userTurnNumber,
                })}
            </p>
          </div>
        )}
      </nav>
    </div>
  );
}
