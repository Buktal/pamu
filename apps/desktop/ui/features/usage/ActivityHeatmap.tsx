/**
 * Single-screen adaptive 52-column annual activity heatmap styled with 5-tier blue `--usage-heatmap-0..4`
 * semantic tokens, `role="grid"` roving keyboard navigation, and a single shared hover/focus tooltip.
 */
import type { UsageHeatmapDay } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokens, formatUsageUsd } from "@/lib/format";
import {
  buildHeatmapGrid,
  buildHeatmapMonthSpans,
  type HeatmapCell,
} from "./heatmapModel";

export interface ActivityHeatmapProps {
  days: readonly UsageHeatmapDay[];
  anchorDate?: Date;
}

export const HEATMAP_LEVEL_CLASSES: Record<HeatmapCell["level"], string> = {
  0: "bg-usage-heatmap-0",
  1: "bg-usage-heatmap-1",
  2: "bg-usage-heatmap-2",
  3: "bg-usage-heatmap-3",
  4: "bg-usage-heatmap-4",
};

const WEEK_ROW_IDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

interface ActiveCellState {
  weekIdx: number;
  dayIdx: number;
  label: string;
}

// Formats a single day's accessible and visual tooltip summary.
function formatCellLabel(
  cell: HeatmapCell,
  t: TFunction,
  unknownLabel: string,
): string {
  const costLabel = formatUsageUsd(
    cell.totalPricedCostNanodollars,
    cell.costConfidence,
    unknownLabel,
  );
  return `${cell.date} · ${cell.turns} ${t("usage.colTurns")} · ${formatCompactTokens(cell.totalTokens)} ${t("usage.heatmapTokensUnit")} · ${costLabel}`;
}

// Renders a 52-column blue contribution heatmap with grid keyboard navigation and one shared tooltip.
export function ActivityHeatmap({ days, anchorDate }: ActivityHeatmapProps) {
  const { t, i18n } = useTranslation();
  const weeks = useMemo(
    () => buildHeatmapGrid(days, anchorDate),
    [days, anchorDate],
  );
  const monthLabels = useMemo(
    () => buildHeatmapMonthSpans(weeks, i18n.language || "en-US"),
    [i18n.language, weeks],
  );
  const unknownLabel = t("usage.confidenceUnknown");
  const columnCount = Math.max(weeks.length, 52);
  const rowCount = WEEK_ROW_IDS.length;
  const gridRef = useRef<HTMLTableElement | null>(null);
  const weekKeys = useMemo(
    () => weeks.map((week) => week.find(Boolean)?.date ?? "blank"),
    [weeks],
  );
  const [focusedPos, setFocusedPos] = useState<{
    weekIdx: number;
    dayIdx: number;
  }>(() => ({
    weekIdx: Math.max(0, weeks.length - 1),
    dayIdx: Math.max(0, (weeks[weeks.length - 1]?.length ?? 1) - 1),
  }));
  const [activeCell, setActiveCell] = useState<ActiveCellState | null>(null);

  const focusCellAt = (nextWeek: number, nextDay: number) => {
    const clampedWeek = Math.max(0, Math.min(weeks.length - 1, nextWeek));
    const col = weeks[clampedWeek];
    if (!col || col.length === 0) return;
    const clampedDay = Math.max(0, Math.min(col.length - 1, nextDay));
    setFocusedPos({ weekIdx: clampedWeek, dayIdx: clampedDay });
    const el = gridRef.current?.querySelector<HTMLElement>(
      `[data-week-idx="${clampedWeek}"][data-day-idx="${clampedDay}"]`,
    );
    el?.focus();
  };

  const handleCellKeyDown = (
    event: React.KeyboardEvent<HTMLTableCellElement>,
    weekIdx: number,
    dayIdx: number,
  ) => {
    switch (event.key) {
      case "ArrowRight":
        event.preventDefault();
        focusCellAt(weekIdx + 1, dayIdx);
        break;
      case "ArrowLeft":
        event.preventDefault();
        focusCellAt(weekIdx - 1, dayIdx);
        break;
      case "ArrowDown":
        event.preventDefault();
        focusCellAt(weekIdx, dayIdx + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusCellAt(weekIdx, dayIdx - 1);
        break;
      case "Home":
        event.preventDefault();
        focusCellAt(0, dayIdx);
        break;
      case "End":
        event.preventDefault();
        focusCellAt(weeks.length - 1, dayIdx);
        break;
      default:
        break;
    }
  };

  return (
    <section
      data-testid="usage-activity-heatmap"
      className="flex flex-col gap-3 rounded-xl bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-base font-medium text-foreground">
            {t("usage.heatmapTitle")}
          </h2>
          <p className="m-0 text-sm text-muted-foreground">
            {t("usage.heatmapSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <span>{t("usage.heatmapLess")}</span>
          {([0, 1, 2, 3, 4] as const).map((lvl) => (
            <span
              key={lvl}
              className={cn(
                "inline-block size-2.5 rounded-sm",
                HEATMAP_LEVEL_CLASSES[lvl],
              )}
            />
          ))}
          <span>{t("usage.heatmapMore")}</span>
        </div>
      </div>

      {days.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {t("usage.heatmapEmpty")}
        </p>
      ) : (
        <div className="relative">
          {activeCell && (
            <div
              role="tooltip"
              data-testid="usage-heatmap-tooltip"
              className="pointer-events-none absolute -top-8 right-0 z-10 rounded-lg border border-border bg-tooltip px-2.5 py-1 text-sm text-tooltip-foreground shadow-sm tabular-nums"
            >
              {activeCell.label}
            </div>
          )}

          <div className="overflow-x-auto pb-1 [scrollbar-gutter:stable]">
            <div className="min-w-[600px]">
              <table
                ref={gridRef}
                data-testid="usage-heatmap-grid"
                // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: WAI-ARIA interactive grid pattern with roving tabindex
                role="grid"
                aria-label={t("usage.heatmapTitle")}
                aria-rowcount={rowCount}
                aria-colcount={columnCount}
                className="flex w-full flex-col gap-1"
                onMouseLeave={() => setActiveCell(null)}
              >
                <tbody className="flex w-full flex-col gap-1">
                  {WEEK_ROW_IDS.map((rowId, dayIdx) => (
                    <tr
                      key={rowId}
                      className="grid w-full gap-x-0.5"
                      style={{
                        gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
                      }}
                    >
                      {weeks.map((week, weekIdx) => {
                        const cell = week[dayIdx];
                        if (!cell) {
                          return (
                            <td
                              key={`empty-${weekKeys[weekIdx]}-${rowId}`}
                              aria-hidden="true"
                              className="block aspect-square w-full p-0"
                            />
                          );
                        }
                        const label = formatCellLabel(cell, t, unknownLabel);
                        const isTabStop =
                          focusedPos.weekIdx === weekIdx &&
                          focusedPos.dayIdx === dayIdx;
                        return (
                          <td
                            key={cell.date}
                            tabIndex={isTabStop ? 0 : -1}
                            aria-label={label}
                            data-level={cell.level}
                            data-week-idx={weekIdx}
                            data-day-idx={dayIdx}
                            onFocus={() => {
                              setFocusedPos({ weekIdx, dayIdx });
                              setActiveCell({ weekIdx, dayIdx, label });
                            }}
                            onBlur={() => setActiveCell(null)}
                            onMouseEnter={() =>
                              setActiveCell({ weekIdx, dayIdx, label })
                            }
                            onKeyDown={(event) =>
                              handleCellKeyDown(event, weekIdx, dayIdx)
                            }
                            className={cn(
                              "block aspect-square w-full min-w-0 rounded-sm border p-0 transition-transform duration-150 hover:scale-110 hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:hover:scale-100",
                              cell.level > 0
                                ? "border-border"
                                : "border-transparent",
                              HEATMAP_LEVEL_CLASSES[cell.level],
                            )}
                          />
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>

              <div
                className="mt-3 grid w-full gap-x-0.5"
                style={{
                  gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
                }}
              >
                {monthLabels.map((item) => (
                  <div
                    key={item.key}
                    className="min-w-0 truncate text-sm text-muted-foreground"
                    style={{ gridColumn: `span ${item.span}` }}
                  >
                    {item.label}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
