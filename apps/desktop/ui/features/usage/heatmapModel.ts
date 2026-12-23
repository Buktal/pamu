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

const MS_PER_UTC_DAY = 86_400_000;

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
    const d = new Date(dayMs);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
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

export interface HeatmapMonthSpan {
  key: string;
  label: string;
  span: number;
}

// Groups consecutive heatmap week columns into up to 12 visible localized month spans.
export function buildHeatmapMonthSpans(
  weeks: readonly (readonly HeatmapCell[])[],
  locale: string,
): HeatmapMonthSpan[] {
  if (weeks.length === 0) return [];
  const formatter = new Intl.DateTimeFormat(locale, { month: "short" });
  const spans: { key: string; label: string; span: number }[] = [];

  for (const week of weeks) {
    const first = week[0];
    if (!first) continue;
    const [yStr, mStr] = first.date.split("-");
    const year = Number(yStr);
    const month = Number(mStr);
    const key = `${year}-${month}`;
    const prev = spans[spans.length - 1];
    if (prev && prev.key === key) {
      prev.span += 1;
    } else {
      const label =
        Number.isFinite(year) && Number.isFinite(month)
          ? formatter.format(new Date(year, month - 1, 1))
          : "";
      spans.push({ key, label, span: 1 });
    }
  }

  // Keep at most 12 visible month labels while preserving total grid column spans.
  const overflowCount = Math.max(0, spans.length - 12);
  return spans.map((item, idx) =>
    idx < overflowCount ? { ...item, label: "" } : item,
  );
}
