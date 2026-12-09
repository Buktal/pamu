/**
 * Pure formatting and calendar grid helpers shared across Settings Usage Stats,
 * Runtime Status, Composer Usage Popover, and in-thread failure recovery surfaces.
 */
import type { CostConfidence, UsageHeatmapDay } from "@pamu/contracts";

// Formats a token integer into compact human-readable form (e.g. 1.24M, 48.5K, 920).
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.trunc(tokens).toLocaleString();
}

const NANODOLLARS_PER_USD = 1_000_000_000;

// Formats integer nanodollars strictly respecting three-state cost confidence (never faking $0 for unknown).
export function formatUsageUsd(
  nanodollars: number | null | undefined,
  confidence: CostConfidence,
  unknownLabel: string,
): string {
  if (
    confidence === "unknown" ||
    nanodollars === null ||
    nanodollars === undefined
  ) {
    return unknownLabel;
  }
  if (!Number.isFinite(nanodollars) || nanodollars < 0) return unknownLabel;
  if (nanodollars === 0) return "$0.00";
  const amount = nanodollars / NANODOLLARS_PER_USD;
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

// Formats a positive nanodollar cache-savings amount as USD.
export function formatSavingsUsd(nanodollars: number): string {
  if (!Number.isFinite(nanodollars) || nanodollars <= 0) return "$0.00";
  const amount = nanodollars / NANODOLLARS_PER_USD;
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

// Formats an optional [0..1] ratio into a whole-percentage string.
export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) {
    return "—";
  }
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

// Formats a remaining countdown duration in milliseconds into a compact string (e.g. "2m 15s", "1h 10m").
export function formatCountdownMs(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0s";
  const totalSecs = Math.ceil(remainingMs / 1_000);
  const hours = Math.floor(totalSecs / 3_600);
  const minutes = Math.floor((totalSecs % 3_600) / 60);
  const seconds = totalSecs % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0)
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

// Computes remaining milliseconds until `resetAtMs`, falling back to `anchorAtMs + retryAfterMs` when unset.
export function resolveRemainingRateLimitMs(
  resetAtMs: number | null | undefined,
  retryAfterMs: number | null | undefined,
  nowMs: number,
  anchorAtMs?: number | null,
): number | null {
  if (typeof resetAtMs === "number" && Number.isFinite(resetAtMs)) {
    return Math.max(0, resetAtMs - nowMs);
  }
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    if (typeof anchorAtMs === "number" && Number.isFinite(anchorAtMs)) {
      return Math.max(0, anchorAtMs + retryAfterMs - nowMs);
    }
    return retryAfterMs;
  }
  return null;
}

// Returns DESIGN.md semantic badge classes for each three-state CostConfidence level.
export function confidenceBadgeClass(confidence: CostConfidence): string {
  switch (confidence) {
    case "known":
      return "bg-success-surface text-success-surface-foreground";
    case "estimated":
      return "bg-info-surface text-info-surface-foreground";
    case "unknown":
      return "bg-warning-surface text-warning-surface-foreground";
  }
}

export interface HeatmapCell {
  date: string;
  turns: number;
  totalTokens: number;
  costConfidence: CostConfidence;
  totalPricedCostNanodollars: number | null;
  level: 0 | 1 | 2 | 3 | 4;
}

// Builds a dense 52-week (364-day) local calendar grid ending at `anchorDate` mapped to intensity levels 0..4.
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

  const end = new Date(
    anchorDate.getFullYear(),
    anchorDate.getMonth(),
    anchorDate.getDate(),
  );
  const totalDays = 52 * 7;
  const cells: HeatmapCell[] = [];
  for (let i = totalDays - 1; i >= 0; i -= 1) {
    const d = new Date(end);
    d.setDate(end.getDate() - i);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const iso = `${yyyy}-${mm}-${dd}`;
    const found = byDate.get(iso);
    const tokens = found?.totalTokens ?? 0;
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (tokens > 0 && maxTokens > 0) {
      const ratio = tokens / maxTokens;
      if (ratio >= 0.75) level = 4;
      else if (ratio >= 0.45) level = 3;
      else if (ratio >= 0.18) level = 2;
      else level = 1;
    }
    cells.push({
      date: iso,
      turns: found?.turns ?? 0,
      totalTokens: tokens,
      costConfidence: found?.costConfidence ?? "unknown",
      totalPricedCostNanodollars: found?.totalPricedCostNanodollars ?? null,
      level,
    });
  }

  const weeks: HeatmapCell[][] = [];
  for (let w = 0; w < 52; w += 1) {
    weeks.push(cells.slice(w * 7, (w + 1) * 7));
  }
  return weeks;
}
