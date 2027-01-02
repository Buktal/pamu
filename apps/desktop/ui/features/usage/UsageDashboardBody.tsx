/**
 * Pure presentational body for Settings -> Usage.
 * Presents lifetime KPI summary strip and 52-week heatmap above an external time-range
 * switcher controlling the multi-model trend line chart and donut distribution chart.
 */
import type {
  PricingSyncStatus,
  UsageDailyPoint,
  UsageDashboardSnapshot,
  UsageDateRange,
  UsageHeatmapDay,
  UsageSummary,
} from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, RefreshCw } from "lucide-react";
import { Fragment, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { SettingsDashedEmptyState } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import {
  formatCompactTokens,
  formatPercent,
  formatSavingsUsd,
  formatUsageUsd,
} from "@/lib/format";
import { ActivityHeatmap } from "./ActivityHeatmap";
import { UsageDistributionChartSlot } from "./UsageDistributionChartSlot";
import { UsageTrendChartSlot } from "./UsageTrendChartSlot";
import {
  computeLifetimeActivityMetrics,
  mergeLifetimeDailyTokens,
} from "./usageFormatters";

export interface UsageDashboardBodyProps {
  lifetimeSnapshot?: UsageDashboardSnapshot;
  snapshot: UsageDashboardSnapshot;
  dateRange: UsageDateRange;
  onDateRangeChange: (next: UsageDateRange) => void;
  refreshing?: boolean;
  onRefresh?: () => void;
  retryingPricing?: boolean;
  onRetryPricingSync?: () => void;
  anchorDate?: Date;
}

// Renders a compact warning banner with Retry action strictly when remote pricing sync failed.
function UsagePricingErrorBanner({
  pricingStatus,
  retrying,
  onRetry,
}: {
  pricingStatus: PricingSyncStatus;
  retrying: boolean;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  if (pricingStatus.lastError === null) return null;
  const title = pricingStatus.usingCachedFallback
    ? t("usage.pricingSyncFailedCachedTitle")
    : t("usage.pricingSyncFailedTitle");
  return (
    <StatusAlert
      tone="warning"
      density="compact"
      role="status"
      data-testid="usage-pricing-error-banner"
      icon={<AlertCircle />}
      title={title}
      description={pricingStatus.lastError}
      action={
        onRetry ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={retrying}
            data-testid="usage-pricing-retry-button"
            onClick={onRetry}
          >
            {t("usage.retry")}
          </Button>
        ) : undefined
      }
    />
  );
}

const DATE_RANGES: readonly {
  value: UsageDateRange;
  labelKey: "usage.range7d" | "usage.range30d";
}[] = [
  { value: "7d", labelKey: "usage.range7d" },
  { value: "30d", labelKey: "usage.range30d" },
];

// Renders the calm borderless `bg-surface` 5-metric lifetime strip with strictly 2 lines per cell.
function UsageSummaryStrip({
  summary,
  dailySeries,
  heatmapDays,
  anchorDate,
}: {
  summary: UsageSummary;
  dailySeries: readonly UsageDailyPoint[];
  heatmapDays: readonly UsageHeatmapDay[];
  anchorDate?: Date;
}) {
  const { t } = useTranslation();
  const metrics = useMemo(
    () =>
      computeLifetimeActivityMetrics(
        mergeLifetimeDailyTokens(dailySeries, heatmapDays),
        anchorDate,
      ),
    [dailySeries, heatmapDays, anchorDate],
  );
  const costText = formatUsageUsd(
    summary.cost.totalPricedCostNanodollars,
    summary.cost.confidence,
    t("usage.confidenceUnknown"),
  );
  const costLabel =
    summary.cost.confidence === "known"
      ? t("usage.cardCostKnown")
      : summary.cost.confidence === "estimated"
        ? t("usage.cardCostEstimated")
        : t("usage.cardCostUnknown");

  const tokenTitle = [
    `${t("usage.bucketInput")}: ${summary.tokens.inputTokens.toLocaleString()}`,
    `${t("usage.bucketOutput")}: ${summary.tokens.outputTokens.toLocaleString()}`,
    `${t("usage.bucketCacheRead")}: ${summary.tokens.cacheReadTokens.toLocaleString()}`,
    `${t("usage.bucketCacheWrite")}: ${summary.tokens.cacheWriteTokens.toLocaleString()}`,
    `${t("usage.bucketReasoning")}: ${summary.tokens.reasoningTokens.toLocaleString()}`,
  ].join(" · ");

  const mixedConfidenceParts = [
    summary.cost.knownCostTurns > 0
      ? t("usage.cardMixedKnownPart", { count: summary.cost.knownCostTurns })
      : null,
    summary.cost.estimatedCostTurns > 0
      ? t("usage.cardMixedEstimatedPart", {
          count: summary.cost.estimatedCostTurns,
        })
      : null,
    summary.cost.unknownCostTurns > 0
      ? t("usage.cardMixedUnknownPart", {
          count: summary.cost.unknownCostTurns,
        })
      : null,
  ].filter(Boolean);

  const costTitle =
    summary.cost.confidence === "unknown"
      ? t("usage.cardUnknownCostHint")
      : [
          mixedConfidenceParts.length > 0
            ? mixedConfidenceParts.join(" · ")
            : null,
          summary.cost.cacheSavingsNanodollars > 0
            ? t("usage.cardCacheSavings", {
                amount: formatSavingsUsd(summary.cost.cacheSavingsNanodollars),
              })
            : null,
        ]
          .filter(Boolean)
          .join(" · ");

  const cacheTitle =
    summary.tokens.cacheReadTokens > 0
      ? [
          `${t("usage.bucketCacheRead")}: ${formatCompactTokens(summary.tokens.cacheReadTokens)}`,
          summary.cost.cacheSavingsNanodollars > 0
            ? t("usage.cardCacheSavings", {
                amount: formatSavingsUsd(summary.cost.cacheSavingsNanodollars),
              })
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : t("usage.cardNoCacheHits");

  const items = [
    {
      key: "tokens",
      value: formatCompactTokens(summary.tokens.totalTokens),
      label: t("usage.cardTotalTokens"),
      title: tokenTitle,
    },
    {
      key: "peak",
      value: formatCompactTokens(metrics.peakDayTokens),
      label: t("usage.cardPeakDay"),
      title: metrics.peakDayDate ?? undefined,
    },
    {
      key: "cost",
      value: costText,
      valueTestId: "usage-summary-cost-value",
      confidence: summary.cost.confidence,
      label: costLabel,
      title: costTitle,
    },
    {
      key: "cache",
      value: formatPercent(summary.cacheHitRate),
      label: t("usage.cardCacheHitRate"),
      title: cacheTitle,
    },
    {
      key: "days",
      value: t("usage.activeDaysValue", { count: summary.activeDays }),
      label: t("usage.cardActiveDays"),
      title: t("usage.activeDaysSummaryHint", {
        turns: summary.totalTurns.toLocaleString(),
        current: metrics.currentStreakDays,
        longest: metrics.longestStreakDays,
      }),
    },
  ];

  return (
    <TooltipProvider delay={300}>
      <section
        data-testid="usage-summary-strip"
        className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl bg-surface sm:flex-row sm:items-center sm:divide-y-0"
      >
        {items.map((item, idx) => {
          const content = (
            <>
              <div
                data-testid={item.valueTestId}
                data-confidence={item.confidence}
                className="truncate text-lg font-medium text-foreground tabular-nums"
              >
                {item.value}
              </div>
              <div className="mt-1 truncate text-sm text-muted-foreground">
                {item.label}
              </div>
            </>
          );
          return (
            <Fragment key={item.key}>
              {idx > 0 && (
                <div
                  aria-hidden="true"
                  className="hidden h-7 w-px shrink-0 bg-border sm:block"
                />
              )}
              {item.title ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Pressable
                        type="button"
                        className="min-w-0 flex-1 cursor-default px-4 py-3.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                  >
                    {content}
                  </TooltipTrigger>
                  <AppTooltipContent side="bottom">
                    {item.title}
                  </AppTooltipContent>
                </Tooltip>
              ) : (
                <div className="min-w-0 flex-1 px-4 py-3.5 text-center">
                  {content}
                </div>
              )}
            </Fragment>
          );
        })}
      </section>
    </TooltipProvider>
  );
}

// Renders lifetime overview, heatmap, time-range switcher, trend/distribution charts, and Refresh.
export function UsageDashboardBody({
  lifetimeSnapshot,
  snapshot,
  dateRange,
  onDateRangeChange,
  refreshing = false,
  onRefresh,
  retryingPricing = false,
  onRetryPricingSync,
  anchorDate,
}: UsageDashboardBodyProps) {
  const { t } = useTranslation();
  const lifetime = lifetimeSnapshot ?? snapshot;
  const activePricingStatus =
    snapshot.pricingStatus.lastError !== null
      ? snapshot.pricingStatus
      : lifetime.pricingStatus;
  const lifetimeEmpty =
    lifetime.summary.totalTurns === 0 &&
    lifetime.heatmapDays.length === 0 &&
    snapshot.dailySeries.length === 0 &&
    snapshot.models.length === 0;
  const rangeEmpty =
    snapshot.dailySeries.length === 0 && snapshot.models.length === 0;

  if (lifetimeEmpty) {
    return (
      <div className="flex flex-col gap-5" data-testid="usage-dashboard-body">
        <UsagePricingErrorBanner
          pricingStatus={activePricingStatus}
          retrying={retryingPricing}
          onRetry={onRetryPricingSync}
        />
        <SettingsDashedEmptyState
          testId="usage-empty-state"
          title={t("usage.emptyTitle")}
          description={t("usage.emptyDescription")}
        />
        {onRefresh && (
          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={refreshing}
              data-testid="usage-refresh-button"
              onClick={onRefresh}
            >
              <RefreshCw
                data-icon="inline-start"
                className={cn(
                  refreshing && "animate-spin motion-reduce:animate-none",
                )}
              />
              {refreshing ? t("usage.refreshing") : t("usage.refresh")}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5" data-testid="usage-dashboard-body">
      <UsagePricingErrorBanner
        pricingStatus={activePricingStatus}
        retrying={retryingPricing}
        onRetry={onRetryPricingSync}
      />

      <UsageSummaryStrip
        summary={lifetime.summary}
        dailySeries={lifetime.dailySeries}
        heatmapDays={lifetime.heatmapDays}
        anchorDate={anchorDate}
      />

      <ActivityHeatmap days={lifetime.heatmapDays} anchorDate={anchorDate} />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-6">
        <h2 className="text-base font-medium text-foreground">
          {t("usage.timeRangeTitle")}
        </h2>
        <SegmentedControl<UsageDateRange>
          value={dateRange}
          onValueChange={onDateRangeChange}
          ariaLabel={t("usage.timeRangeTitle")}
          size="sm"
          variant="recessed"
          testId="usage-date-range-control"
          options={DATE_RANGES.map((opt) => ({
            value: opt.value,
            label: t(opt.labelKey),
          }))}
        />
      </div>

      {rangeEmpty ? (
        <SettingsDashedEmptyState
          testId="usage-range-empty-state"
          title={t("usage.rangeEmptyTitle")}
          description={t("usage.rangeEmptyDescription")}
        />
      ) : (
        <>
          <section className="flex flex-col gap-3 rounded-xl bg-surface p-4">
            <h3 className="text-base font-medium text-foreground">
              {t("usage.trendTitle")}
            </h3>
            <UsageTrendChartSlot
              points={snapshot.dailySeries}
              models={snapshot.models}
              dateRange={dateRange}
              anchorDate={anchorDate}
            />
          </section>

          <UsageDistributionChartSlot
            models={snapshot.models}
            providers={snapshot.providers}
          />
        </>
      )}

      {onRefresh && (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={refreshing}
            data-testid="usage-refresh-button"
            onClick={onRefresh}
          >
            <RefreshCw
              data-icon="inline-start"
              className={cn(
                refreshing && "animate-spin motion-reduce:animate-none",
              )}
            />
            {refreshing ? t("usage.refreshing") : t("usage.refresh")}
          </Button>
        </div>
      )}
    </div>
  );
}
