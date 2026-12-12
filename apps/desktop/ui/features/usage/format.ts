/**
 * Re-exports shared token/cost/rate-limit formatting helpers from `@/lib/format`
 * and builds the 52-week local usage heatmap grid for Settings -> Usage Stats.
 */
import type { CostConfidence, UsageHeatmapDay } from "@pamu/contracts";

export {
  confidenceBadgeClass,
  formatCompactTokens,
  formatCountdownMs,
  formatPercent,
  formatSavingsUsd,
  formatUsageUsd,
  resolveRemainingRateLimitMs,
} from "@/lib/format";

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
