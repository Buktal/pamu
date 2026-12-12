/**
 * Pure presentational body for Settings -> Data & Stats -> Usage Stats -> App Usage tab.
 * Supports light and dark theme surfaces with localized number formatting.
 */
import type {
  UsageDashboardSnapshot,
  UsageDateRange,
  UsageSummary,
} from "@pamu/contracts";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  formatCompactTokens,
  formatPercent,
  formatSavingsUsd,
  formatUsageUsd,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import { ActivityHeatmap } from "./ActivityHeatmap";
import {
  CostConfidenceBadge,
  ModelBreakdownTable,
  ProviderBreakdownTable,
  ThreadBreakdownTable,
} from "./UsageBreakdownTables";
import { UsageTrendChartSlot } from "./UsageTrendChartSlot";

export interface AppUsageBodyProps {
  snapshot: UsageDashboardSnapshot;
  dateRange: UsageDateRange;
  onDateRangeChange: (next: UsageDateRange) => void;
  onOpenThread?: (threadId: string) => void;
  onRequestReset: () => void;
  anchorDate?: Date;
}

const DATE_RANGES: readonly {
  value: UsageDateRange;
  labelKey:
    | "usage.rangeToday"
    | "usage.range7d"
    | "usage.range30d"
    | "usage.rangeAll";
}[] = [
  { value: "today", labelKey: "usage.rangeToday" },
  { value: "7d", labelKey: "usage.range7d" },
  { value: "30d", labelKey: "usage.range30d" },
  { value: "all", labelKey: "usage.rangeAll" },
];

// Renders the 5-card top KPI strip summarizing tokens, 3-state cost, active turns/days, cache hit rate, and models.
function UsageSummaryStrip({ summary }: { summary: UsageSummary }) {
  const { t } = useTranslation();
  const totalCostText = formatUsageUsd(
    summary.cost.totalPricedCostNanodollars,
    summary.cost.confidence,
    t("usage.confidenceUnknown"),
  );
  const tokenBreakdownTitle = [
    `${t("usage.bucketInput")}: ${summary.tokens.inputTokens.toLocaleString()}`,
    `${t("usage.bucketOutput")}: ${summary.tokens.outputTokens.toLocaleString()}`,
    `${t("usage.bucketCacheRead")}: ${summary.tokens.cacheReadTokens.toLocaleString()}`,
    `${t("usage.bucketCacheWrite")}: ${summary.tokens.cacheWriteTokens.toLocaleString()}`,
    `${t("usage.bucketReasoning")}: ${summary.tokens.reasoningTokens.toLocaleString()}`,
  ].join(" · ");

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <div
        className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-4"
        title={tokenBreakdownTitle}
      >
        <span className="text-ui-xs text-muted-foreground">
          {t("usage.cardTotalTokens")}
        </span>
        <span className="font-mono text-ui-xl font-semibold tabular-nums text-foreground">
          {formatCompactTokens(summary.tokens.totalTokens)}
        </span>
        <span className="truncate text-ui-xs text-subtle-foreground">
          {t("usage.bucketInput")}{" "}
          {formatCompactTokens(summary.tokens.inputTokens)} ·{" "}
          {t("usage.bucketOutput")}{" "}
          {formatCompactTokens(summary.tokens.outputTokens)}
        </span>
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-xs text-muted-foreground">
            {t("usage.cardTotalCost")}
          </span>
          <CostConfidenceBadge confidence={summary.cost.confidence} />
        </div>
        <span
          data-testid="usage-summary-cost-value"
          className="font-mono text-ui-xl font-semibold tabular-nums text-foreground"
        >
          {totalCostText}
        </span>
        <span className="truncate text-ui-xs text-subtle-foreground">
          {summary.cost.confidence === "unknown"
            ? t("usage.cardUnknownCostHint")
            : summary.cost.cacheSavingsNanodollars > 0
              ? t("usage.cardCacheSavings", {
                  amount: formatSavingsUsd(
                    summary.cost.cacheSavingsNanodollars,
                  ),
                })
              : t("usage.cardMixedConfidenceHint", {
                  known: summary.cost.knownCostTurns,
                  estimated: summary.cost.estimatedCostTurns,
                  unknown: summary.cost.unknownCostTurns,
                })}
        </span>
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-4">
        <span className="text-ui-xs text-muted-foreground">
          {t("usage.cardActiveDaysTurns")}
        </span>
        <span className="font-mono text-ui-xl font-semibold tabular-nums text-foreground">
          {summary.totalTurns.toLocaleString()}
        </span>
        <span className="text-ui-xs text-subtle-foreground">
          {t("usage.cardActiveDaysCount", { days: summary.activeDays })}
        </span>
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-4">
        <span className="text-ui-xs text-muted-foreground">
          {t("usage.cardCacheHitRate")}
        </span>
        <span className="font-mono text-ui-xl font-semibold tabular-nums text-foreground">
          {formatPercent(summary.cacheHitRate)}
        </span>
        <span className="truncate text-ui-xs text-subtle-foreground">
          {summary.tokens.cacheReadTokens > 0
            ? `${t("usage.bucketCacheRead")} ${formatCompactTokens(summary.tokens.cacheReadTokens)}`
            : t("usage.cardNoCacheHits")}
        </span>
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-4">
        <span className="text-ui-xs text-muted-foreground">
          {t("usage.cardActiveModelsProviders")}
        </span>
        <span className="font-mono text-ui-xl font-semibold tabular-nums text-foreground">
          {summary.activeModels}
        </span>
        <span className="truncate text-ui-xs text-subtle-foreground">
          {t("usage.cardProvidersModelsSub", {
            providers: summary.activeProviders,
            models: summary.activeModels,
          })}
        </span>
      </div>
    </div>
  );
}

// Renders the date-range tablist header and lazy daily trend chart card.
function UsageTrendCard({
  snapshot,
  dateRange,
  onDateRangeChange,
}: {
  snapshot: UsageDashboardSnapshot;
  dateRange: UsageDateRange;
  onDateRangeChange: (next: UsageDateRange) => void;
}) {
  const { t } = useTranslation();

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-ui-base font-medium text-foreground">
          {t("usage.trendTitle")}
        </h2>
        <div
          className="inline-flex items-center gap-1 rounded-lg bg-surface p-1"
          role="tablist"
          aria-label={t("usage.trendTitle")}
        >
          {DATE_RANGES.map((opt) => {
            const active = dateRange === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onDateRangeChange(opt.value)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-ui-xs font-medium transition-colors",
                  active
                    ? "bg-panel text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t(opt.labelKey)}
              </button>
            );
          })}
        </div>
      </div>
      <UsageTrendChartSlot points={snapshot.dailySeries} />
    </section>
  );
}

// Renders the 5-card top summary strip, annual heatmap, lazy daily trend chart, breakdown tables, and reset footer.
export function AppUsageBody({
  snapshot,
  dateRange,
  onDateRangeChange,
  onOpenThread,
  onRequestReset,
  anchorDate,
}: AppUsageBodyProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-5" data-testid="app-usage-body">
      <UsageSummaryStrip summary={snapshot.summary} />

      <ActivityHeatmap days={snapshot.heatmapDays} anchorDate={anchorDate} />

      <UsageTrendCard
        snapshot={snapshot}
        dateRange={dateRange}
        onDateRangeChange={onDateRangeChange}
      />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ProviderBreakdownTable providers={snapshot.providers} />
        <ModelBreakdownTable models={snapshot.models} />
      </div>

      <ThreadBreakdownTable
        threads={snapshot.threads}
        onOpenThread={onOpenThread}
      />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-panel px-4 py-3">
        <span className="text-ui-xs text-muted-foreground">
          {t("usage.storageStatsFooter", {
            raw: snapshot.rawRecordCount.toLocaleString(),
            rollups: snapshot.rollupRowCount.toLocaleString(),
          })}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="usage-reset-trigger-button"
          onClick={onRequestReset}
          className="border-destructive text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
        >
          <Trash2 data-icon="inline-start" />
          {t("usage.resetButton")}
        </Button>
      </div>
    </div>
  );
}
