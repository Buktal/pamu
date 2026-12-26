/**
 * Builds the 52-week local usage heatmap grid and daily/weekly/cumulative display columns
 * for Settings -> Usage Stats.
 */
import type { CostConfidence, UsageHeatmapDay } from "@pamu/contracts";
import { chunk } from "es-toolkit";
import { finalizeThreeStateCost, formatUtcDayIndex } from "./usageFormatters";

export type HeatmapMode = "daily" | "weekly" | "cumulative";

export interface HeatmapCell {
  date: string;
  turns: number;
  totalTokens: number;
  costConfidence: CostConfidence;
  totalPricedCostNanodollars: number | null;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface HeatmapDisplayCell {
  key: string;
  date: string;
  turns: number;
  totalTokens: number;
  costConfidence: CostConfidence;
  totalPricedCostNanodollars: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  hasUsage: boolean;
  columnHover: boolean;
}

export interface HeatmapDisplayColumn {
  key: string;
  monthDate: string;
  endDate: string;
  totalTokens: number;
  turns: number;
  costConfidence: CostConfidence;
  totalPricedCostNanodollars: number | null;
  cells: HeatmapDisplayCell[];
}

export interface HeatmapMonthSpan {
  key: string;
  label: string;
  span: number;
}

const HEATMAP_DISPLAY_WEEK_COUNT = 52;
const HEATMAP_DAYS_PER_WEEK = 7;
const HEATMAP_VISIBLE_MONTH_LABELS = 12;
const MS_PER_UTC_DAY = 86_400_000;

// Computes a 0..4 intensity tier strictly against the active maximum value.
function levelForValue(value: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || max <= 0) return 0;
  const ratio = value / max;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.18) return 2;
  return 1;
}

// Computes how many vertical cells (1..7) fill from the bottom up for weekly/cumulative columns.
function filledRowsForValue(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.min(
    HEATMAP_DAYS_PER_WEEK,
    Math.max(1, Math.ceil((value / max) * HEATMAP_DAYS_PER_WEEK)),
  );
}

// Combines multiple day-level cost summaries honestly without fabricating `$0` for unknown days.
function aggregateCost(cells: readonly HeatmapCell[]): {
  confidence: CostConfidence;
  totalNanodollars: number | null;
} {
  let hasKnown = false;
  let hasEstimated = false;
  let hasUnknown = false;
  let total = 0;

  for (const cell of cells) {
    if (cell.turns === 0 && cell.totalTokens === 0) continue;
    if (cell.costConfidence === "known") {
      hasKnown = true;
      total += cell.totalPricedCostNanodollars ?? 0;
    } else if (cell.costConfidence === "estimated") {
      hasEstimated = true;
      total += cell.totalPricedCostNanodollars ?? 0;
    } else {
      hasUnknown = true;
    }
  }

  return finalizeThreeStateCost({
    hasKnown,
    hasEstimated,
    hasUnknown,
    totalNanodollars: total,
  });
}

// Resolves a column's representative month date, anchoring to the 1st of the month when present.
function resolveColumnMonthDate(week: readonly HeatmapCell[]): string {
  const firstOfMonth = week.find((cell) => cell.date.endsWith("-01"));
  return firstOfMonth?.date ?? week[0]?.date ?? "";
}

// Builds a Sunday-aligned 365-day calendar grid ending at `anchorDate` using pure `Date.UTC` day math (DST-safe).
export function buildHeatmapGrid(
  days: readonly UsageHeatmapDay[],
  anchorDate: Date = new Date(),
): HeatmapCell[][] {
  const byDate = new Map<string, UsageHeatmapDay>();
  let maxTokens = 0;
  for (const day of days) {
    byDate.set(day.date, day);
    if (day.totalTokens > maxTokens) maxTokens = day.totalTokens;
  }

  const endUtcMs = Date.UTC(
    anchorDate.getFullYear(),
    anchorDate.getMonth(),
    anchorDate.getDate(),
  );
  const startUtcMs = endUtcMs - 364 * MS_PER_UTC_DAY;
  // Align first column to Sunday so every row represents a consistent weekday across columns.
  const startWeekday = new Date(startUtcMs).getUTCDay();
  const gridStartUtcMs = startUtcMs - startWeekday * MS_PER_UTC_DAY;

  const cells: HeatmapCell[] = [];
  for (let dayMs = gridStartUtcMs; dayMs <= endUtcMs; dayMs += MS_PER_UTC_DAY) {
    const iso = formatUtcDayIndex(Math.floor(dayMs / MS_PER_UTC_DAY));
    const found = byDate.get(iso);
    const tokens = found?.totalTokens ?? 0;
    cells.push({
      date: iso,
      turns: found?.turns ?? 0,
      totalTokens: tokens,
      costConfidence: found?.costConfidence ?? "unknown",
      totalPricedCostNanodollars: found?.totalPricedCostNanodollars ?? null,
      level: levelForValue(tokens, maxTokens),
    });
  }

  return chunk(cells, HEATMAP_DAYS_PER_WEEK);
}

// Normalizes raw week arrays to exactly 52 columns (keeping the trailing 52 weeks or padding leading blanks).
function normalizeTo52Weeks(
  weeks: readonly (readonly HeatmapCell[])[],
): HeatmapCell[][] {
  const trimmed =
    weeks.length > HEATMAP_DISPLAY_WEEK_COUNT
      ? weeks.slice(weeks.length - HEATMAP_DISPLAY_WEEK_COUNT)
      : weeks;
  const result: HeatmapCell[][] = trimmed.map((week) => [...week]);
  const missing = HEATMAP_DISPLAY_WEEK_COUNT - result.length;
  for (let i = 0; i < missing; i += 1) {
    result.unshift([]);
  }
  return result;
}

// Builds exactly 52 display columns for `daily`, `weekly`, or `cumulative` heatmap modes.
export function buildHeatmapDisplayColumns(
  weeks: readonly (readonly HeatmapCell[])[],
  mode: HeatmapMode,
): HeatmapDisplayColumn[] {
  const normalized = normalizeTo52Weeks(weeks);
  if (mode === "daily") {
    return normalized.map((week, weekIdx) => {
      const cost = aggregateCost(week);
      const totalTokens = week.reduce((sum, c) => sum + c.totalTokens, 0);
      const turns = week.reduce((sum, c) => sum + c.turns, 0);
      const endDate = week[week.length - 1]?.date ?? "";
      return {
        key: `daily-${weekIdx}`,
        monthDate: resolveColumnMonthDate(week) || endDate,
        endDate,
        totalTokens,
        turns,
        costConfidence: cost.confidence,
        totalPricedCostNanodollars: cost.totalNanodollars,
        cells: Array.from({ length: HEATMAP_DAYS_PER_WEEK }, (_, dayIdx) => {
          const cell = week[dayIdx];
          if (!cell) {
            return {
              key: `daily-empty-${weekIdx}-${dayIdx}`,
              date: "",
              turns: 0,
              totalTokens: 0,
              costConfidence: "unknown",
              totalPricedCostNanodollars: null,
              level: 0,
              hasUsage: false,
              columnHover: false,
            };
          }
          return {
            key: cell.date,
            date: cell.date,
            turns: cell.turns,
            totalTokens: cell.totalTokens,
            costConfidence: cell.costConfidence,
            totalPricedCostNanodollars: cell.totalPricedCostNanodollars,
            level: cell.level,
            hasUsage: cell.totalTokens > 0,
            columnHover: false,
          };
        }),
      };
    });
  }

  const weeklyTotals = normalized.map((week) =>
    week.reduce((sum, c) => sum + c.totalTokens, 0),
  );
  const weeklyTurns = normalized.map((week) =>
    week.reduce((sum, c) => sum + c.turns, 0),
  );
  const values =
    mode === "weekly"
      ? weeklyTotals
      : weeklyTotals.reduce<number[]>((acc, total) => {
          acc.push((acc[acc.length - 1] ?? 0) + total);
          return acc;
        }, []);
  const turnValues =
    mode === "weekly"
      ? weeklyTurns
      : weeklyTurns.reduce<number[]>((acc, count) => {
          acc.push((acc[acc.length - 1] ?? 0) + count);
          return acc;
        }, []);
  const maxValue = Math.max(0, ...values);

  return normalized.map((week, weekIdx) => {
    const value = values[weekIdx] ?? 0;
    const turns = turnValues[weekIdx] ?? 0;
    const level = levelForValue(value, maxValue);
    const filledRows = filledRowsForValue(value, maxValue);
    const cost =
      mode === "weekly"
        ? aggregateCost(week)
        : aggregateCost(normalized.slice(0, weekIdx + 1).flat());
    const endDate = week[week.length - 1]?.date ?? "";

    return {
      key: `${mode}-${weekIdx}`,
      monthDate: resolveColumnMonthDate(week) || endDate,
      endDate,
      totalTokens: value,
      turns,
      costConfidence: cost.confidence,
      totalPricedCostNanodollars: cost.totalNanodollars,
      cells: Array.from({ length: HEATMAP_DAYS_PER_WEEK }, (_, dayIdx) => {
        const isFilled = dayIdx >= HEATMAP_DAYS_PER_WEEK - filledRows;
        return {
          key: `${mode}-${weekIdx}-${dayIdx}`,
          date: week[dayIdx]?.date ?? endDate,
          turns,
          totalTokens: value,
          costConfidence: cost.confidence,
          totalPricedCostNanodollars: cost.totalNanodollars,
          level: isFilled ? level : 0,
          hasUsage: isFilled && value > 0,
          columnHover: true,
        };
      }),
    };
  });
}

// Groups consecutive heatmap week columns into up to 12 visible localized month spans.
export function buildHeatmapMonthSpans(
  columns: readonly Pick<HeatmapDisplayColumn, "monthDate">[],
  locale: string,
): HeatmapMonthSpan[] {
  if (columns.length === 0) return [];
  const formatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
  });
  const spans: HeatmapMonthSpan[] = [];

  for (const col of columns) {
    if (!col.monthDate) {
      const prev = spans[spans.length - 1];
      if (prev) prev.span += 1;
      else spans.push({ key: "blank", label: "", span: 1 });
      continue;
    }
    const [yStr, mStr] = col.monthDate.split("-");
    const year = Number(yStr);
    const month = Number(mStr);
    const key = `${year}-${month}`;
    const prev = spans[spans.length - 1];
    if (prev && prev.key === key) {
      prev.span += 1;
    } else {
      const label =
        Number.isFinite(year) && Number.isFinite(month)
          ? formatter.format(new Date(Date.UTC(year, month - 1, 1)))
          : "";
      spans.push({ key, label, span: 1 });
    }
  }

  // Keep at most 12 visible month labels while preserving total grid column spans.
  const overflowCount = Math.max(
    0,
    spans.length - HEATMAP_VISIBLE_MONTH_LABELS,
  );
  return spans.map((item, idx) =>
    idx < overflowCount ? { ...item, label: "" } : item,
  );
}

export interface HeatmapGridCoord {
  weekIdx: number;
  dayIdx: number;
}

export type HeatmapNavKey =
  "ArrowRight" | "ArrowLeft" | "ArrowDown" | "ArrowUp" | "Home" | "End";

// Finds the last interactive heatmap cell so roving tabindex always lands on a real rendered date.
export function findLastInteractiveHeatmapCell(
  columns: readonly HeatmapDisplayColumn[],
): HeatmapGridCoord {
  for (let weekIdx = columns.length - 1; weekIdx >= 0; weekIdx -= 1) {
    for (let dayIdx = HEATMAP_DAYS_PER_WEEK - 1; dayIdx >= 0; dayIdx -= 1) {
      if (columns[weekIdx]?.cells[dayIdx]?.date) {
        return { weekIdx, dayIdx };
      }
    }
  }
  return { weekIdx: 0, dayIdx: 0 };
}

// Finds the first interactive heatmap cell as a fallback for `Home` navigation.
function findFirstInteractiveHeatmapCell(
  columns: readonly HeatmapDisplayColumn[],
): HeatmapGridCoord {
  for (let weekIdx = 0; weekIdx < columns.length; weekIdx += 1) {
    for (let dayIdx = 0; dayIdx < HEATMAP_DAYS_PER_WEEK; dayIdx += 1) {
      if (columns[weekIdx]?.cells[dayIdx]?.date) {
        return { weekIdx, dayIdx };
      }
    }
  }
  return { weekIdx: 0, dayIdx: 0 };
}

// Resolves keyboard grid navigation strictly onto interactive cells with valid dates.
export function resolveHeatmapKeyMove(
  columns: readonly HeatmapDisplayColumn[],
  current: HeatmapGridCoord,
  key: HeatmapNavKey,
): HeatmapGridCoord {
  const isValid = (weekIdx: number, dayIdx: number): boolean =>
    Boolean(columns[weekIdx]?.cells[dayIdx]?.date);

  if (key === "ArrowRight") {
    for (let w = current.weekIdx + 1; w < columns.length; w += 1) {
      if (isValid(w, current.dayIdx))
        return { weekIdx: w, dayIdx: current.dayIdx };
    }
    return current;
  }
  if (key === "ArrowLeft") {
    for (let w = current.weekIdx - 1; w >= 0; w -= 1) {
      if (isValid(w, current.dayIdx))
        return { weekIdx: w, dayIdx: current.dayIdx };
    }
    return current;
  }
  if (key === "ArrowDown") {
    for (let d = current.dayIdx + 1; d < HEATMAP_DAYS_PER_WEEK; d += 1) {
      if (isValid(current.weekIdx, d))
        return { weekIdx: current.weekIdx, dayIdx: d };
    }
    return current;
  }
  if (key === "ArrowUp") {
    for (let d = current.dayIdx - 1; d >= 0; d -= 1) {
      if (isValid(current.weekIdx, d))
        return { weekIdx: current.weekIdx, dayIdx: d };
    }
    return current;
  }
  if (key === "Home") {
    for (let w = 0; w < columns.length; w += 1) {
      if (isValid(w, current.dayIdx))
        return { weekIdx: w, dayIdx: current.dayIdx };
    }
    return findFirstInteractiveHeatmapCell(columns);
  }
  for (let w = columns.length - 1; w >= 0; w -= 1) {
    if (isValid(w, current.dayIdx))
      return { weekIdx: w, dayIdx: current.dayIdx };
  }
  return findLastInteractiveHeatmapCell(columns);
}
