/**
 * Builds the 52-week local usage heatmap grid for Settings -> Usage Stats.
 */
import type { CostConfidence, UsageHeatmapDay } from "@pamu/contracts";

export interface HeatmapCell {
  date: string;
  turns: number;
  totalTokens: number;
  costConfidence: CostConfidence;
  totalPricedCostNanodollars: number | null;
  level: 0 | 1 | 2 | 3 | 4;
}

// Builds a Sunday-aligned 365-day local calendar grid ending at `anchorDate` mapped to intensity levels 0..4.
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
  const start = new Date(end);
  start.setDate(end.getDate() - 364);
  // Align first column to Sunday so every row represents a consistent weekday across columns.
  const gridStart = new Date(start);
  gridStart.setDate(start.getDate() - start.getDay());

  const cells: HeatmapCell[] = [];
  for (let d = new Date(gridStart); d <= end; d.setDate(d.getDate() + 1)) {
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
  for (let offset = 0; offset < cells.length; offset += 7) {
    weeks.push(cells.slice(offset, offset + 7));
  }
  return weeks;
}
