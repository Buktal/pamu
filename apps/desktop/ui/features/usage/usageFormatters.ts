/**
 * Pure, host-independent chart palette, three-state cost, and lifetime activity streak helpers
 * for Settings -> Usage.
 */
import type { CostConfidence } from "@pamu/contracts";
import { formatUsageUsd } from "@/lib/format";

export const USAGE_CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
] as const;

const MS_PER_UTC_DAY = 86_400_000;

// Finalizes accumulated cost flags and nanodollar sum into honest three-state CostConfidence.
export function finalizeThreeStateCost(input: {
  hasKnown: boolean;
  hasEstimated: boolean;
  hasUnknown: boolean;
  totalNanodollars: number;
}): { confidence: CostConfidence; totalNanodollars: number | null } {
  if (!input.hasKnown && !input.hasEstimated) {
    return { confidence: "unknown", totalNanodollars: null };
  }
  if (input.hasKnown && !input.hasEstimated && !input.hasUnknown) {
    return { confidence: "known", totalNanodollars: input.totalNanodollars };
  }
  return { confidence: "estimated", totalNanodollars: input.totalNanodollars };
}

// Formats three-state USD spend and prefixes `~` when confidence is `estimated`.
export function formatEstimatedAwareUsageUsd(
  nanodollars: number | null | undefined,
  confidence: CostConfidence,
  unknownLabel: string,
): string {
  const formatted = formatUsageUsd(nanodollars, confidence, unknownLabel);
  if (formatted === unknownLabel) return formatted;
  return confidence === "estimated" ? `~${formatted}` : formatted;
}

// Resolves a stable semantic chart CSS variable cycling through `--chart-1..6`.
export function resolveUsageChartColor(index: number): string {
  return (
    USAGE_CHART_COLORS[index % USAGE_CHART_COLORS.length] ??
    USAGE_CHART_COLORS[0]
  );
}

// Formats a UTC epoch day index into a canonical `YYYY-MM-DD` key.
export function formatUtcDayIndex(dayIndex: number): string {
  const date = new Date(dayIndex * MS_PER_UTC_DAY);
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Parses a `YYYY-MM-DD` calendar key into an integer UTC day index, or `null` when invalid.
export function parseCalendarDayIndex(dateKey: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / MS_PER_UTC_DAY);
}

export interface DailyTokensEntry {
  date: string;
  totalTokens: number;
}

// Merges unclamped lifetime `dailySeries` (including >365d rollups) with `heatmapDays` by calendar date.
export function mergeLifetimeDailyTokens(
  dailySeries: readonly { date: string; tokens: { totalTokens: number } }[],
  heatmapDays: readonly { date: string; totalTokens: number }[],
): DailyTokensEntry[] {
  const byDate = new Map<string, number>();
  for (const point of dailySeries) {
    byDate.set(
      point.date,
      Math.max(byDate.get(point.date) ?? 0, point.tokens.totalTokens),
    );
  }
  for (const day of heatmapDays) {
    byDate.set(day.date, Math.max(byDate.get(day.date) ?? 0, day.totalTokens));
  }
  return [...byDate.entries()].map(([date, totalTokens]) => ({
    date,
    totalTokens,
  }));
}

export interface LifetimeActivityMetrics {
  peakDayTokens: number;
  peakDayDate: string | null;
  currentStreakDays: number;
  longestStreakDays: number;
}

// Computes peak daily token volume and active-day streaks using DST-safe `Date.UTC` day math.
export function computeLifetimeActivityMetrics(
  days: readonly DailyTokensEntry[],
  anchorDate: Date = new Date(),
): LifetimeActivityMetrics {
  const activeIndices = new Set<number>();
  let peakDayTokens = 0;
  let peakDayDate: string | null = null;

  for (const day of days) {
    if (day.totalTokens > peakDayTokens) {
      peakDayTokens = day.totalTokens;
      peakDayDate = day.date;
    }
    if (day.totalTokens > 0) {
      const idx = parseCalendarDayIndex(day.date);
      if (idx !== null) activeIndices.add(idx);
    }
  }

  const sorted = [...activeIndices].sort((a, b) => a - b);
  let longestStreakDays = 0;
  let run = 0;
  let prev: number | null = null;
  for (const idx of sorted) {
    run = prev !== null && idx === prev + 1 ? run + 1 : 1;
    if (run > longestStreakDays) longestStreakDays = run;
    prev = idx;
  }

  const todayIndex = Math.floor(
    Date.UTC(
      anchorDate.getFullYear(),
      anchorDate.getMonth(),
      anchorDate.getDate(),
    ) / MS_PER_UTC_DAY,
  );
  let cursor = activeIndices.has(todayIndex)
    ? todayIndex
    : activeIndices.has(todayIndex - 1)
      ? todayIndex - 1
      : null;
  let currentStreakDays = 0;
  while (cursor !== null && activeIndices.has(cursor)) {
    currentStreakDays += 1;
    cursor -= 1;
  }

  return {
    peakDayTokens,
    peakDayDate,
    currentStreakDays,
    longestStreakDays,
  };
}
