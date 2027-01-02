/**
 * Single-screen responsive 52-column annual Token activity heatmap supporting
 * `daily`, `weekly`, and `cumulative` modes, `--usage-heatmap-0..4` semantic tokens,
 * `role="grid"` roving keyboard navigation, and a shared Base UI cell-anchored tooltip.
 */
import type { UsageHeatmapDay } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AppTooltipContent,
  Tooltip,
  TooltipProvider,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { formatCompactTokens } from "@/lib/format";
import {
  buildHeatmapDisplayColumns,
  buildHeatmapGrid,
  buildHeatmapMonthSpans,
  findLastInteractiveHeatmapCell,
  type HeatmapDisplayCell,
  type HeatmapDisplayColumn,
  type HeatmapGridCoord,
  type HeatmapMode,
  type HeatmapNavKey,
  resolveHeatmapKeyMove,
} from "./heatmapModel";
import { formatEstimatedAwareUsageUsd } from "./usageFormatters";

export interface ActivityHeatmapProps {
  days: readonly UsageHeatmapDay[];
  anchorDate?: Date;
}

export const HEATMAP_LEVEL_CLASSES: Record<
  HeatmapDisplayCell["level"],
  string
> = {
  0: "bg-usage-heatmap-0",
  1: "bg-usage-heatmap-1",
  2: "bg-usage-heatmap-2",
  3: "bg-usage-heatmap-3",
  4: "bg-usage-heatmap-4",
};

const HEATMAP_MODES: readonly {
  value: HeatmapMode;
  labelKey:
    | "usage.heatmapModeDaily"
    | "usage.heatmapModeWeekly"
    | "usage.heatmapModeCumulative";
}[] = [
  { value: "daily", labelKey: "usage.heatmapModeDaily" },
  { value: "weekly", labelKey: "usage.heatmapModeWeekly" },
  { value: "cumulative", labelKey: "usage.heatmapModeCumulative" },
];

const WEEK_ROW_IDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const COLUMN_COUNT = 52;
const NAV_KEYS = new Set<string>([
  "ArrowRight",
  "ArrowLeft",
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
]);

interface ActiveCellState {
  weekIdx: number;
  dayIdx: number;
  label: string;
  anchorEl: HTMLTableCellElement;
}

const POINTER_CLOSE_DELAY_MS = 120;

// Formats a single day, week, or cumulative column tooltip summary with honest 3-state cost.
function formatTooltipLabel(
  mode: HeatmapMode,
  col: HeatmapDisplayColumn,
  cell: HeatmapDisplayCell,
  t: TFunction,
  unknownLabel: string,
): string {
  const costLabel = formatEstimatedAwareUsageUsd(
    mode === "daily"
      ? cell.totalPricedCostNanodollars
      : col.totalPricedCostNanodollars,
    mode === "daily" ? cell.costConfidence : col.costConfidence,
    unknownLabel,
  );
  const tokens = mode === "daily" ? cell.totalTokens : col.totalTokens;
  const turns = mode === "daily" ? cell.turns : col.turns;
  const prefix =
    mode === "weekly"
      ? t("usage.heatmapWeekLabel", { date: col.endDate })
      : mode === "cumulative"
        ? t("usage.heatmapCumulativeLabel", { date: col.endDate })
        : cell.date;
  return `${prefix} · ${formatCompactTokens(tokens)} ${t("usage.tokensUnit")} · ${turns} ${t("usage.colTurns")} · ${costLabel}`;
}

// Renders the 52-column month label axis below the heatmap grid.
function ActivityHeatmapMonthAxis({
  monthLabels,
}: {
  monthLabels: readonly { key: string; label: string; span: number }[];
}) {
  return (
    <div
      className="mt-3 grid w-full gap-x-0.5"
      style={{
        gridTemplateColumns: `repeat(${COLUMN_COUNT}, minmax(0, 1fr))`,
      }}
    >
      {monthLabels.map((item) => (
        <div
          key={item.key}
          className="min-w-0 truncate text-sm text-subtle-foreground"
          style={{ gridColumn: `span ${item.span}` }}
        >
          {item.label}
        </div>
      ))}
    </div>
  );
}

// Renders a responsive 52-column blue Token activity heatmap with mode tabs and keyboard grid nav.
export function ActivityHeatmap({ days, anchorDate }: ActivityHeatmapProps) {
  const { t, i18n } = useTranslation();
  const [mode, setMode] = useState<HeatmapMode>("daily");
  const weeks = useMemo(
    () => buildHeatmapGrid(days, anchorDate),
    [days, anchorDate],
  );
  const columns = useMemo(
    () => buildHeatmapDisplayColumns(weeks, mode),
    [weeks, mode],
  );
  const monthLabels = useMemo(
    () => buildHeatmapMonthSpans(columns, i18n.language || "en-US"),
    [i18n.language, columns],
  );
  const unknownLabel = t("usage.confidenceUnknown");
  const gridRef = useRef<HTMLTableElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [focusedPos, setFocusedPos] = useState<HeatmapGridCoord>(() =>
    findLastInteractiveHeatmapCell(columns),
  );
  const [activeCell, setActiveCell] = useState<ActiveCellState | null>(null);

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearActiveCell = useCallback(() => {
    cancelPendingClose();
    setActiveCell(null);
  }, [cancelPendingClose]);

  const activateCell = useCallback(
    (
      weekIdx: number,
      dayIdx: number,
      label: string,
      anchorEl: HTMLTableCellElement,
    ) => {
      cancelPendingClose();
      setActiveCell({ weekIdx, dayIdx, label, anchorEl });
    },
    [cancelPendingClose],
  );

  // Keeps the tooltip open while the pointer crosses between the grid and the floating popup.
  const schedulePointerClose = useCallback(
    (relatedTarget: EventTarget | null) => {
      if (
        relatedTarget instanceof Node &&
        (tooltipRef.current?.contains(relatedTarget) ||
          gridRef.current?.contains(relatedTarget))
      ) {
        cancelPendingClose();
        return;
      }
      cancelPendingClose();
      closeTimerRef.current = setTimeout(() => {
        setActiveCell(null);
        closeTimerRef.current = null;
      }, POINTER_CLOSE_DELAY_MS);
    },
    [cancelPendingClose],
  );

  useEffect(() => cancelPendingClose, [cancelPendingClose]);

  const effectiveFocusedPos = columns[focusedPos.weekIdx]?.cells[
    focusedPos.dayIdx
  ]?.date
    ? focusedPos
    : findLastInteractiveHeatmapCell(columns);

  const focusCellAt = (nextWeek: number, nextDay: number) => {
    setFocusedPos({ weekIdx: nextWeek, dayIdx: nextDay });
    const el = gridRef.current?.querySelector<HTMLElement>(
      `[data-week-idx="${nextWeek}"][data-day-idx="${nextDay}"]`,
    );
    el?.focus();
  };

  const handleCellKeyDown = (
    event: React.KeyboardEvent<HTMLTableCellElement>,
    weekIdx: number,
    dayIdx: number,
  ) => {
    if (event.key === "Escape") {
      if (activeCell) {
        event.preventDefault();
        event.stopPropagation();
        clearActiveCell();
      }
      return;
    }
    if (!NAV_KEYS.has(event.key)) return;
    event.preventDefault();
    const next = resolveHeatmapKeyMove(
      columns,
      { weekIdx, dayIdx },
      event.key as HeatmapNavKey,
    );
    if (next.weekIdx !== weekIdx || next.dayIdx !== dayIdx) {
      focusCellAt(next.weekIdx, next.dayIdx);
    }
  };

  const activeColumnIdx = activeCell?.weekIdx ?? null;

  return (
    <section
      data-testid="usage-activity-heatmap"
      className="flex flex-col gap-3 rounded-xl bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-medium text-foreground">
          {t("usage.heatmapTitle")}
        </h2>
        <SegmentedControl<HeatmapMode>
          value={mode}
          onValueChange={(next) => {
            setMode(next);
            clearActiveCell();
          }}
          ariaLabel={t("usage.heatmapTitle")}
          size="sm"
          variant="recessed"
          testId="usage-heatmap-mode-control"
          options={HEATMAP_MODES.map((opt) => ({
            value: opt.value,
            label: t(opt.labelKey),
          }))}
        />
      </div>

      <div className="relative">
        <TooltipProvider delay={0} closeDelay={0}>
          <Tooltip
            open={Boolean(activeCell)}
            onOpenChange={(open) => {
              if (!open) clearActiveCell();
            }}
          >
            <AppTooltipContent
              ref={tooltipRef}
              role="tooltip"
              data-testid="usage-heatmap-tooltip"
              anchor={activeCell?.anchorEl ?? null}
              side="top"
              sideOffset={6}
              collisionPadding={8}
              onMouseEnter={cancelPendingClose}
              onMouseLeave={(event) =>
                schedulePointerClose(event.relatedTarget)
              }
              className="max-w-[calc(100vw-1rem)] whitespace-normal wrap-break-word text-center tabular-nums sm:max-w-md"
            >
              {activeCell?.label}
            </AppTooltipContent>
          </Tooltip>
        </TooltipProvider>

        <table
          ref={gridRef}
          data-testid="usage-heatmap-grid"
          // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: WAI-ARIA interactive grid pattern with roving tabindex
          role="grid"
          aria-label={t("usage.heatmapTitle")}
          aria-rowcount={WEEK_ROW_IDS.length}
          aria-colcount={COLUMN_COUNT}
          className="flex w-full flex-col gap-1"
          onMouseLeave={(event) => schedulePointerClose(event.relatedTarget)}
        >
          <tbody className="flex w-full flex-col gap-1">
            {WEEK_ROW_IDS.map((rowId, dayIdx) => (
              <tr
                key={rowId}
                className="grid w-full gap-x-0.5"
                style={{
                  gridTemplateColumns: `repeat(${COLUMN_COUNT}, minmax(0, 1fr))`,
                }}
              >
                {columns.map((col, weekIdx) => {
                  const cell = col.cells[dayIdx];
                  if (!cell?.date) {
                    return (
                      <td
                        key={`blank-${col.key}-${rowId}`}
                        aria-hidden="true"
                        className="block aspect-square w-full p-0"
                      />
                    );
                  }
                  const label = formatTooltipLabel(
                    mode,
                    col,
                    cell,
                    t,
                    unknownLabel,
                  );
                  const isTabStop =
                    effectiveFocusedPos.weekIdx === weekIdx &&
                    effectiveFocusedPos.dayIdx === dayIdx;
                  const isColumnHighlighted =
                    cell.columnHover && activeColumnIdx === weekIdx;
                  return (
                    <td
                      key={cell.key}
                      tabIndex={isTabStop ? 0 : -1}
                      aria-label={label}
                      data-level={cell.level}
                      data-week-idx={weekIdx}
                      data-day-idx={dayIdx}
                      onFocus={(event) => {
                        setFocusedPos({ weekIdx, dayIdx });
                        activateCell(
                          weekIdx,
                          dayIdx,
                          label,
                          event.currentTarget,
                        );
                      }}
                      onBlur={clearActiveCell}
                      onMouseEnter={(event) =>
                        activateCell(
                          weekIdx,
                          dayIdx,
                          label,
                          event.currentTarget,
                        )
                      }
                      onKeyDown={(event) =>
                        handleCellKeyDown(event, weekIdx, dayIdx)
                      }
                      className={cn(
                        "block aspect-square w-full min-w-0 rounded-sm border p-0 transition-colors duration-150 hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        isColumnHighlighted || cell.hasUsage
                          ? isColumnHighlighted
                            ? "border-border-hover"
                            : "border-border"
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

        <ActivityHeatmapMonthAxis monthLabels={monthLabels} />
      </div>
    </section>
  );
}
