/**
 * Thread cumulative usage section and "View full stats" footer embedded inside the
 * Composer context-usage popover.
 */
import type { CostConfidence, ThreadUsageSummary } from "@pamu/contracts";
import { cn } from "cn";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  confidenceBadgeClass,
  formatCompactTokens,
  formatPercent,
  formatUsageUsd,
} from "@/lib/usageFormat";

// Renders the compact three-state cost confidence badge inside the thread usage popover.
function PopoverCostConfidenceBadge({
  confidence,
}: {
  confidence: CostConfidence;
}) {
  const { t } = useTranslation();
  const label =
    confidence === "known"
      ? t("usage.confidenceKnown")
      : confidence === "estimated"
        ? t("usage.confidenceEstimated")
        : t("usage.confidenceUnknown");
  return (
    <span
      data-testid={`cost-confidence-${confidence}`}
      data-confidence={confidence}
      className={cn(
        "inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium",
        confidenceBadgeClass(confidence),
      )}
    >
      {label}
    </span>
  );
}

export interface ThreadUsagePopoverSectionProps {
  summary: ThreadUsageSummary | null;
  loading?: boolean;
  onOpenFullStats?: () => void;
}

// Renders cumulative thread token buckets, cache hit rate, honest 3-state cost, and full-stats navigation link.
export function ThreadUsagePopoverSection({
  summary,
  loading = false,
  onOpenFullStats,
}: ThreadUsagePopoverSectionProps) {
  const { t } = useTranslation();
  const hasUsage = summary !== null && summary.turns > 0;
  const costText = summary
    ? formatUsageUsd(
        summary.cost.totalPricedCostNanodollars,
        summary.cost.confidence,
        t("usage.confidenceUnknown"),
      )
    : null;

  return (
    <div
      data-testid="popover-thread-usage-section"
      className="flex flex-col gap-2.5 border-t border-border pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-base font-medium text-foreground">
          {t("usage.popoverThreadUsageTitle")}
        </span>
        {hasUsage && (
          <span className="font-mono text-sm tabular-nums text-muted-foreground">
            {t("usage.cardTurnsCount", { count: summary.turns })}
          </span>
        )}
      </div>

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
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">
              {t("usage.cardTotalTokens")}
            </span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {formatCompactTokens(summary.tokens.totalTokens)}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-sm text-subtle-foreground">
            <span className="truncate font-mono tabular-nums">
              {t("usage.bucketInput")}{" "}
              {formatCompactTokens(summary.tokens.inputTokens)}
            </span>
            <span className="truncate text-right font-mono tabular-nums">
              {t("usage.bucketOutput")}{" "}
              {formatCompactTokens(summary.tokens.outputTokens)}
            </span>
            {summary.tokens.cacheReadTokens > 0 && (
              <span className="truncate font-mono tabular-nums">
                {t("usage.bucketCacheRead")}{" "}
                {formatCompactTokens(summary.tokens.cacheReadTokens)}
              </span>
            )}
            {summary.tokens.cacheWriteTokens > 0 && (
              <span className="truncate text-right font-mono tabular-nums">
                {t("usage.bucketCacheWrite")}{" "}
                {formatCompactTokens(summary.tokens.cacheWriteTokens)}
              </span>
            )}
            {summary.tokens.reasoningTokens > 0 && (
              <span className="truncate font-mono tabular-nums">
                {t("usage.bucketReasoning")}{" "}
                {formatCompactTokens(summary.tokens.reasoningTokens)}
              </span>
            )}
          </div>

          {summary.tokens.cacheReadTokens > 0 && (
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="text-muted-foreground">
                {t("usage.cardCacheHitRate")}
              </span>
              <span className="font-mono text-sm tabular-nums text-foreground">
                {formatPercent(summary.cacheHitRate)}
              </span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">{t("usage.colCost")}</span>
            <div className="inline-flex items-center gap-1.5">
              <span
                data-testid="popover-thread-usage-cost"
                className="font-mono font-medium tabular-nums text-foreground"
              >
                {costText}
              </span>
              <PopoverCostConfidenceBadge
                confidence={summary.cost.confidence}
              />
            </div>
          </div>
        </div>
      )}

      {onOpenFullStats && (
        <Pressable
          type="button"
          data-testid="popover-view-full-stats"
          onClick={onOpenFullStats}
          className="mt-0.5 flex w-full items-center justify-between rounded-md border-t border-border-subtle pt-2.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <span>{t("usage.popoverViewFullStats")}</span>
          <ChevronRight className="size-3.5" />
        </Pressable>
      )}
    </div>
  );
}
