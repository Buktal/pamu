/**
 * Pure view-model builders for Usage Stats smooth multi-model trend line chart
 * and model/agent donut distribution chart.
 */
import type {
  CostConfidence,
  UsageDailyPoint,
  UsageDateRange,
  UsageModelBreakdown,
  UsageProviderBreakdown,
} from "@pamu/contracts";
import type { ChartConfig } from "@/components/ui/chart";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import {
  finalizeThreeStateCost,
  formatUtcDayIndex,
  parseCalendarDayIndex,
  resolveUsageChartColor,
} from "./usageFormatters";

const MAX_TREND_SERIES = 6;
const MAX_PIE_SLICES = 6;

export interface TrendSeriesSpec {
  key: string;
  modelId: string;
  label: string;
  color: string;
}

export interface DailyModelTrendDatum {
  date: string;
  label: string;
  totalTokens: number;
  costNanodollars: number | null;
  costConfidence: CostConfidence;
  [seriesKey: string]: string | number | null;
}

export interface DailyModelTrendViewModel {
  series: TrendSeriesSpec[];
  chartConfig: ChartConfig;
  chartData: DailyModelTrendDatum[];
  maxSeriesTokens: number;
}

export interface UsageDistributionSlice {
  key: string;
  label: string;
  color: string;
  totalTokens: number;
  share: number;
  costConfidence: CostConfidence;
  totalPricedCostNanodollars: number | null;
}

export interface UsageDistributionViewModel {
  chartConfig: ChartConfig;
  slices: UsageDistributionSlice[];
  totalTokens: number;
}

// Normalizes raw model IDs, replacing empty or sentinel `"unknown"` labels with localized copy.
function normalizeModelLabel(
  modelId: string | null | undefined,
  unknownModelLabel: string,
): string {
  const trimmed = modelId?.trim() ?? "";
  if (!trimmed || trimmed === "unknown") return unknownModelLabel;
  return trimmed;
}

// Formats a `YYYY-MM-DD` date key as a short localized UTC month/day tick label.
function formatShortDayLabel(dateKey: string, locale: string): string {
  const dayIndex = parseCalendarDayIndex(dateKey);
  if (dayIndex === null) return dateKey;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(dayIndex * 86_400_000));
}

// Builds the ordered list of calendar dates backing the trend line chart.
function resolveTrendDates(
  points: readonly UsageDailyPoint[],
  dateRange: UsageDateRange,
  anchorDate?: Date,
): string[] {
  if (dateRange === "all") {
    const indices: number[] = [];
    for (const point of points) {
      const idx = parseCalendarDayIndex(point.date);
      if (idx !== null) indices.push(idx);
    }
    if (indices.length === 0) return [];
    const minIdx = Math.min(...indices);
    const maxIdx = Math.max(...indices);
    const startIdx = maxIdx === minIdx ? minIdx - 6 : minIdx;
    const dates: string[] = [];
    for (let idx = startIdx; idx <= maxIdx; idx += 1) {
      dates.push(formatUtcDayIndex(idx));
    }
    return dates;
  }
  const windowDays = dateRange === "today" ? 1 : dateRange === "7d" ? 7 : 30;
  const effectiveAnchor = anchorDate ?? new Date();
  const endIndex = Math.floor(
    Date.UTC(
      effectiveAnchor.getFullYear(),
      effectiveAnchor.getMonth(),
      effectiveAnchor.getDate(),
    ) / 86_400_000,
  );
  const dates: string[] = [];
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    dates.push(formatUtcDayIndex(endIndex - offset));
  }
  return dates;
}

// Aggregates model totals across providers so trend line colors align 1-to-1 with donut slices.
function rankTopModels(
  models: readonly UsageModelBreakdown[],
  points: readonly UsageDailyPoint[],
  unknownModelLabel: string,
): { rawKey: string; label: string; totalTokens: number }[] {
  const totals = new Map<string, { label: string; totalTokens: number }>();

  for (const model of models) {
    if (model.tokens.totalTokens <= 0) continue;
    const rawKey = model.modelId.trim() || "unknown";
    const existing = totals.get(rawKey);
    if (existing) {
      existing.totalTokens += model.tokens.totalTokens;
    } else {
      totals.set(rawKey, {
        label: normalizeModelLabel(rawKey, unknownModelLabel),
        totalTokens: model.tokens.totalTokens,
      });
    }
  }

  // Fall back to daily model breakdowns when caller omits pre-aggregated `models`.
  if (totals.size === 0) {
    for (const point of points) {
      for (const m of point.models) {
        if (m.totalTokens <= 0) continue;
        const rawKey = m.modelId.trim() || "unknown";
        const existing = totals.get(rawKey);
        if (existing) {
          existing.totalTokens += m.totalTokens;
        } else {
          totals.set(rawKey, {
            label: normalizeModelLabel(rawKey, unknownModelLabel),
            totalTokens: m.totalTokens,
          });
        }
      }
    }
  }

  return [...totals.entries()]
    .map(([rawKey, info]) => ({ rawKey, ...info }))
    .sort(
      (a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label),
    )
    .slice(0, MAX_TREND_SERIES);
}

// Builds the continuous multi-model trend view model scaled to the visible single-series peak.
export function buildDailyModelTrendViewModel(params: {
  points: readonly UsageDailyPoint[];
  models: readonly UsageModelBreakdown[];
  dateRange: UsageDateRange;
  locale: string;
  unknownModelLabel: string;
  anchorDate?: Date;
}): DailyModelTrendViewModel {
  const ranked = rankTopModels(
    params.models,
    params.points,
    params.unknownModelLabel,
  );
  const series: TrendSeriesSpec[] = ranked.map((entry, idx) => ({
    key: `model${idx}`,
    modelId: entry.rawKey,
    label: entry.label,
    color: resolveUsageChartColor(idx),
  }));
  const keyByModelId = new Map(series.map((s) => [s.modelId, s.key]));
  const chartConfig: ChartConfig = {};
  for (const s of series) {
    chartConfig[s.key] = { label: s.label, color: s.color };
  }

  const pointsByDate = new Map(params.points.map((p) => [p.date, p]));
  const dates = resolveTrendDates(
    params.points,
    params.dateRange,
    params.anchorDate,
  );

  let maxSeriesTokens = 0;
  const chartData: DailyModelTrendDatum[] = dates.map((date) => {
    const point = pointsByDate.get(date);
    const row: DailyModelTrendDatum = {
      date,
      label: formatShortDayLabel(date, params.locale),
      totalTokens: point?.tokens.totalTokens ?? 0,
      costNanodollars: point?.cost.totalPricedCostNanodollars ?? null,
      costConfidence: point?.cost.confidence ?? "unknown",
    };
    for (const s of series) {
      row[s.key] = 0;
    }
    if (point) {
      for (const m of point.models) {
        const rawKey = m.modelId.trim() || "unknown";
        const key = keyByModelId.get(rawKey);
        if (!key) continue;
        const nextVal = Number(row[key] ?? 0) + m.totalTokens;
        row[key] = nextVal;
        if (nextVal > maxSeriesTokens) maxSeriesTokens = nextVal;
      }
    }
    return row;
  });

  return { series, chartConfig, chartData, maxSeriesTokens };
}

// Filters multi-series tooltip payloads to strictly positive values so 0-token models stay hidden.
export function filterPositiveTooltipPayload<T extends { value?: unknown }>(
  payload: readonly T[] | undefined,
): T[] {
  return (payload ?? []).filter((item) => {
    const numeric =
      typeof item.value === "number" ? item.value : Number(item.value);
    return Number.isFinite(numeric) && numeric > 0;
  });
}

interface DistributionBucket {
  label: string;
  totalTokens: number;
  knownNanodollars: number;
  estimatedNanodollars: number;
  hasKnown: boolean;
  hasEstimated: boolean;
  hasUnknown: boolean;
}

// Merges a row's cost fields honestly into a distribution bucket accumulator.
function mergeBucketCost(
  bucket: DistributionBucket,
  cost: {
    confidence: CostConfidence;
    knownCostNanodollars: number;
    estimatedCostNanodollars: number;
    unknownCostTurns: number;
  },
): void {
  if (cost.confidence === "known") {
    bucket.hasKnown = true;
    bucket.knownNanodollars += cost.knownCostNanodollars;
  } else if (cost.confidence === "estimated") {
    bucket.hasEstimated = true;
    bucket.knownNanodollars += cost.knownCostNanodollars;
    bucket.estimatedNanodollars += cost.estimatedCostNanodollars;
    if (cost.unknownCostTurns > 0) bucket.hasUnknown = true;
  } else {
    bucket.hasUnknown = true;
  }
}

// Finalizes a bucket accumulator into honest 3-state cost confidence and nanodollars.
function finalizeBucketCost(bucket: DistributionBucket): {
  confidence: CostConfidence;
  totalNanodollars: number | null;
} {
  return finalizeThreeStateCost({
    hasKnown: bucket.hasKnown,
    hasEstimated: bucket.hasEstimated,
    hasUnknown: bucket.hasUnknown,
    totalNanodollars: bucket.knownNanodollars + bucket.estimatedNanodollars,
  });
}

// Counts distinct active agent instances `(provider, instanceId)` with positive token usage.
export function countDistinctActiveAgents(
  providers: readonly UsageProviderBreakdown[],
): number {
  const keys = new Set<string>();
  for (const prov of providers) {
    if (prov.tokens.totalTokens <= 0) continue;
    keys.add(`${prov.provider.toLowerCase()}::${prov.instanceId ?? ""}`);
  }
  return keys.size;
}

// Builds donut distribution slices (Top 5 + Other when > 6 entries) with honest 3-state cost totals.
export function buildUsageDistributionViewModel(params: {
  models: readonly UsageModelBreakdown[];
  providers: readonly UsageProviderBreakdown[];
  dimension: "model" | "provider";
  unknownModelLabel: string;
  otherLabel: string;
}): UsageDistributionViewModel {
  const buckets = new Map<string, DistributionBucket>();

  if (params.dimension === "model") {
    for (const model of params.models) {
      if (model.tokens.totalTokens <= 0) continue;
      const key = model.modelId.trim() || "unknown";
      const existing = buckets.get(key) ?? {
        label: normalizeModelLabel(key, params.unknownModelLabel),
        totalTokens: 0,
        knownNanodollars: 0,
        estimatedNanodollars: 0,
        hasKnown: false,
        hasEstimated: false,
        hasUnknown: false,
      };
      existing.totalTokens += model.tokens.totalTokens;
      mergeBucketCost(existing, model.cost);
      buckets.set(key, existing);
    }
  } else {
    const instancesPerKind = new Map<string, number>();
    for (const prov of params.providers) {
      if (prov.tokens.totalTokens <= 0) continue;
      const kind = prov.provider.toLowerCase();
      instancesPerKind.set(kind, (instancesPerKind.get(kind) ?? 0) + 1);
    }
    for (const prov of params.providers) {
      if (prov.tokens.totalTokens <= 0) continue;
      const kind = prov.provider.toLowerCase();
      const multiInstance = (instancesPerKind.get(kind) ?? 0) > 1;
      const instanceSuffix = prov.instanceId?.trim() ?? "";
      const key =
        multiInstance && instanceSuffix ? `${kind}::${instanceSuffix}` : kind;
      const label =
        multiInstance && instanceSuffix && instanceSuffix.toLowerCase() !== kind
          ? `${providerDisplayLabel(kind)} (${instanceSuffix})`
          : providerDisplayLabel(kind);
      const existing = buckets.get(key) ?? {
        label,
        totalTokens: 0,
        knownNanodollars: 0,
        estimatedNanodollars: 0,
        hasKnown: false,
        hasEstimated: false,
        hasUnknown: false,
      };
      existing.totalTokens += prov.tokens.totalTokens;
      mergeBucketCost(existing, prov.cost);
      buckets.set(key, existing);
    }
  }

  const sorted = [...buckets.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label),
  );
  const totalTokens = sorted.reduce((sum, b) => sum + b.totalTokens, 0);
  const shouldMergeOther = sorted.length > MAX_PIE_SLICES;
  const visibleLimit = shouldMergeOther ? MAX_PIE_SLICES - 1 : MAX_PIE_SLICES;
  const finalBuckets = sorted.slice(0, visibleLimit);

  if (shouldMergeOther) {
    const otherBucket: DistributionBucket = {
      label: params.otherLabel,
      totalTokens: 0,
      knownNanodollars: 0,
      estimatedNanodollars: 0,
      hasKnown: false,
      hasEstimated: false,
      hasUnknown: false,
    };
    for (const item of sorted.slice(visibleLimit)) {
      otherBucket.totalTokens += item.totalTokens;
      otherBucket.knownNanodollars += item.knownNanodollars;
      otherBucket.estimatedNanodollars += item.estimatedNanodollars;
      otherBucket.hasKnown ||= item.hasKnown;
      otherBucket.hasEstimated ||= item.hasEstimated;
      otherBucket.hasUnknown ||= item.hasUnknown;
    }
    if (otherBucket.totalTokens > 0) finalBuckets.push(otherBucket);
  }

  const slices: UsageDistributionSlice[] = finalBuckets.map((bucket, idx) => {
    const cost = finalizeBucketCost(bucket);
    return {
      key: `slice${idx}`,
      label: bucket.label,
      color: resolveUsageChartColor(idx),
      totalTokens: bucket.totalTokens,
      share: totalTokens > 0 ? bucket.totalTokens / totalTokens : 0,
      costConfidence: cost.confidence,
      totalPricedCostNanodollars: cost.totalNanodollars,
    };
  });

  const chartConfig: ChartConfig = {};
  for (const slice of slices) {
    chartConfig[slice.key] = { label: slice.label, color: slice.color };
  }

  return { chartConfig, slices, totalTokens };
}
