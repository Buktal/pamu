/**
 * Pure presentational body for Settings -> Data & Stats -> Usage Stats -> App Usage tab.
 * Supports light and dark theme surfaces with localized number formatting.
 */
import type {
  UsageDashboardSnapshot,
  UsageDateRange,
  UsageSummary,
} from "@pamu/contracts";
import { BarChart3, Trash2 } from "lucide-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  formatCompactTokens,
  formatPercent,
  formatSavingsUsd,
  formatUsageUsd,
} from "@/lib/usageFormat";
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

// Renders the borderless `bg-surface` compact horizontal KPI strip summarizing tokens, 3-state cost, turns/days, cache hit rate, and models.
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

  const items = [
    {
      key: "tokens",
      value: formatCompactTokens(summary.tokens.totalTokens),
      label: t("usage.cardTotalTokens"),
      title: tokenBreakdownTitle,
      subLabel: `${t("usage.bucketInput")} ${formatCompactTokens(summary.tokens.inputTokens)} · ${t("usage.bucketOutput")} ${formatCompactTokens(summary.tokens.outputTokens)}`,
    },
    {
      key: "cost",
      value: totalCostText,
      valueTestId: "usage-summary-cost-value",
      label: t("usage.cardTotalCost"),
      badge: <CostConfidenceBadge confidence={summary.cost.confidence} />,
      subLabel:
        summary.cost.confidence === "unknown"
          ? t("usage.cardUnknownCostHint")
          : summary.cost.cacheSavingsNanodollars > 0
            ? t("usage.cardCacheSavings", {
                amount: formatSavingsUsd(summary.cost.cacheSavingsNanodollars),
              })
            : t("usage.cardMixedConfidenceHint", {
                known: summary.cost.knownCostTurns,
                estimated: summary.cost.estimatedCostTurns,
                unknown: summary.cost.unknownCostTurns,
              }),
    },
    {
      key: "turns",
      value: summary.totalTurns.toLocaleString(),
      label: t("usage.cardActiveDaysTurns"),
      subLabel: t("usage.cardActiveDaysCount", { days: summary.activeDays }),
    },
    {
      key: "cache",
      value: formatPercent(summary.cacheHitRate),
      label: t("usage.cardCacheHitRate"),
      subLabel:
        summary.tokens.cacheReadTokens > 0
          ? `${t("usage.bucketCacheRead")} ${formatCompactTokens(summary.tokens.cacheReadTokens)}`
          : t("usage.cardNoCacheHits"),
    },
    {
      key: "models",
      value: summary.activeModels.toLocaleString(),
      label: t("usage.cardActiveModelsProviders"),
      subLabel: t("usage.cardProvidersModelsSub", {
        providers: summary.activeProviders.toLocaleString(),
        models: summary.activeModels.toLocaleString(),
      }),
    },
  ];

  return (
    <section
      data-testid="usage-summary-strip"
      className="flex flex-col overflow-hidden rounded-xl bg-surface sm:flex-row sm:items-center"
    >
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {index > 0 && (
            <div
              aria-hidden="true"
              className="mx-4 h-px bg-border sm:mx-0 sm:h-7 sm:w-px"
            />
          )}
          <div
            className="min-w-0 flex-1 px-4 py-3.5 text-center"
            title={item.title}
          >
            <div
              data-testid={item.valueTestId}
              className="truncate text-lg font-medium text-foreground tabular-nums"
            >
              {item.value}
            </div>
            <div className="mt-1 flex items-center justify-center gap-1.5 truncate text-sm text-muted-foreground">
              <span className="truncate">{item.label}</span>
              {item.badge}
            </div>
            {item.subLabel && (
              <div className="mt-0.5 truncate text-sm text-subtle-foreground">
                {item.subLabel}
              </div>
            )}
          </div>
        </Fragment>
      ))}
    </section>
  );
}

// Renders the external time-range pill switcher and borderless `bg-surface` lazy daily trend chart card.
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
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-medium text-foreground">
          {t("usage.trendTitle")}
        </h2>
        <SegmentedControl<UsageDateRange>
          value={dateRange}
          onValueChange={onDateRangeChange}
          ariaLabel={t("usage.trendTitle")}
          size="sm"
          variant="pill"
          options={DATE_RANGES.map((opt) => ({
            value: opt.value,
            label: t(opt.labelKey),
          }))}
        />
      </div>
      <section className="flex flex-col gap-3 rounded-xl bg-surface p-4">
        <UsageTrendChartSlot points={snapshot.dailySeries} />
      </section>
    </div>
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
  const isEmpty =
    snapshot.summary.totalTurns === 0 &&
    snapshot.heatmapDays.length === 0 &&
    snapshot.dailySeries.length === 0 &&
    snapshot.providers.length === 0 &&
    snapshot.models.length === 0 &&
    snapshot.threads.length === 0;

  if (isEmpty) {
    return (
      <div className="flex flex-col gap-5" data-testid="app-usage-body">
        <div className="rounded-xl bg-surface">
          <EmptyState
            data-testid="app-usage-empty-state"
            icon={<BarChart3 />}
            title={t("usage.emptyTitle")}
            description={t("usage.emptyDescription")}
            action={
              dateRange !== "all" &&
              (snapshot.rawRecordCount > 0 || snapshot.rollupRowCount > 0) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onDateRangeChange("all")}
                >
                  {t("usage.emptyViewAllAction")}
                </Button>
              ) : undefined
            }
          />
        </div>
      </div>
    );
  }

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

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface px-4 py-3">
        <span className="text-sm text-muted-foreground">
          {t("usage.storageStatsFooter", {
            raw: snapshot.rawRecordCount.toLocaleString(),
            rollups: snapshot.rollupRowCount.toLocaleString(),
          })}
        </span>
        <Button
          type="button"
          variant="destructive-outline"
          size="sm"
          data-testid="usage-reset-trigger-button"
          onClick={onRequestReset}
        >
          <Trash2 data-icon="inline-start" />
          {t("usage.resetButton")}
        </Button>
      </div>
    </div>
  );
}
