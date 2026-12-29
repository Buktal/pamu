/**
 * Thread cumulative token breakdown, cache hit rate, and priced-cost section embedded inside
 * the Composer context-capacity popover. Omits cost completely when unpriced (`confidence === "unknown"`).
 */
import type { ThreadUsageSummary } from "@pamu/contracts";
import { cn } from "cn";
import { useTranslation } from "react-i18next";
import {
  formatCompactTokens,
  formatPercent,
  formatUsageUsd,
} from "@/lib/format";

export interface ThreadUsagePopoverSectionProps {
  summary: ThreadUsageSummary | null;
  loading?: boolean;
}

// Renders single-column color-dot token buckets, cache hit rate, and honest priced cost.
export function ThreadUsagePopoverSection({
  summary,
  loading = false,
}: ThreadUsagePopoverSectionProps) {
  const { t } = useTranslation();
  const hasUsage = summary !== null && summary.turns > 0;
  const buckets = hasUsage
    ? [
        {
          key: "input",
          label: t("usage.bucketInput"),
          value: summary.tokens.inputTokens,
          dotClass: "bg-chart-1",
        },
        {
          key: "cacheRead",
          label: t("usage.bucketCacheRead"),
          value: summary.tokens.cacheReadTokens,
          dotClass: "bg-chart-2",
        },
        {
          key: "cacheWrite",
          label: t("usage.bucketCacheWrite"),
          value: summary.tokens.cacheWriteTokens,
          dotClass: "bg-chart-5",
        },
        {
          key: "output",
          label: t("usage.bucketOutput"),
          value: summary.tokens.outputTokens,
          dotClass: "bg-chart-3",
        },
        {
          key: "reasoning",
          label: t("usage.bucketReasoning"),
          value: summary.tokens.reasoningTokens,
          dotClass: "bg-chart-4",
        },
      ].filter((bucket) => bucket.value > 0)
    : [];

  const showCacheRate =
    hasUsage &&
    summary.cacheHitRate !== null &&
    (summary.tokens.cacheReadTokens > 0 || summary.cacheHitRate > 0);
  const showCost = hasUsage && summary.cost.confidence !== "unknown";
  const costText =
    showCost && summary
      ? formatUsageUsd(
          summary.cost.totalPricedCostNanodollars,
          summary.cost.confidence,
          "",
        )
      : null;

  return (
    <div
      data-testid="popover-thread-usage-section"
      className="flex flex-col gap-2.5 border-t border-border-subtle pt-3"
    >
      <span className="text-xs font-medium text-muted-foreground">
        {t("usage.popoverThreadUsageTitle")}
      </span>
      {loading && !summary ? (
        <p className="m-0 text-sm text-subtle-foreground">
          {t("usage.loading")}
        </p>
      ) : !hasUsage ? (
        <p
          data-testid="popover-thread-usage-empty"
          className="m-0 text-sm text-subtle-foreground"
        >
          {t("usage.popoverNoThreadUsage")}
        </p>
      ) : (
        <>
          {buckets.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {buckets.map((bucket) => (
                <div
                  key={bucket.key}
                  className="flex min-w-0 items-center gap-2 text-sm"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      bucket.dotClass,
                    )}
                  />
                  <span className="min-w-0 truncate text-muted-foreground">
                    {bucket.label}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-sm tabular-nums text-foreground">
                    {formatCompactTokens(bucket.value)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {(showCacheRate || showCost) && (
            <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5 text-sm">
              {showCacheRate && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t("usage.popoverAvgCacheHitRate")}
                  </span>
                  <span className="font-mono text-sm tabular-nums text-foreground">
                    {formatPercent(summary.cacheHitRate)}
                  </span>
                </div>
              )}
              {showCost && costText && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t("usage.colCost")}
                  </span>
                  <span
                    data-testid="popover-thread-usage-cost"
                    className="font-mono text-sm tabular-nums text-foreground"
                  >
                    {summary.cost.confidence === "estimated"
                      ? `~${costText}`
                      : costText}
                  </span>
                </div>
              )}
            </div>
          )}

          <p className="m-0 text-xs tabular-nums text-subtle-foreground">
            {t("usage.popoverTotalSummary", {
              total: formatCompactTokens(summary.tokens.totalTokens),
              turns: summary.turns,
            })}
          </p>
        </>
      )}
    </div>
  );
}
