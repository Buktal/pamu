/**
 * Slim tonal telemetry strip for the Call Trace workbench.
 * Aligns single-row inline tabular metrics with an explicit Show/Hide Timeline toggle
 * controlling the collapsible dual-track waterfall.
 */

import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { formatCompactTokens, formatPercent } from "@/lib/format";
import { TraceWaterfallBar } from "./TraceWaterfallBar";
import {
  formatTraceDuration,
  formatTraceSpend,
  type TraceOverviewMetrics,
} from "./traceModel";
import type { TraceWaterfallLayout } from "./traceTimelineModel";

interface TraceOverviewHeaderProps {
  metrics: TraceOverviewMetrics;
  waterfall: TraceWaterfallLayout;
  waterfallExpanded: boolean;
  onToggleWaterfall: () => void;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
}

// Compact single-row inline telemetry summary keeping key metrics scannable without oversized KPI blocks.
function TraceInlineMetrics({ metrics }: { metrics: TraceOverviewMetrics }) {
  const { t } = useTranslation();

  const stepParts = [
    t("trace.metricToolsCount", { count: metrics.toolCallCount }),
  ];
  if (metrics.subagentCount > 0) {
    stepParts.push(
      t("trace.metricSubagentsCount", { count: metrics.subagentCount }),
    );
  }

  const spendLabel = metrics.hasUsage
    ? formatTraceSpend(
        metrics.costNanodollars,
        metrics.costConfidence,
        t("trace.metricUnpriced"),
      )
    : null;

  return (
    <div
      data-testid="trace-inline-metrics"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm"
    >
      <div className="flex shrink-0 items-center gap-1.5">
        {metrics.isLive && (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 animate-pulse rounded-full bg-info motion-reduce:animate-none"
          />
        )}
        <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
          {metrics.turnCount > 0
            ? formatTraceDuration(metrics.activeDurationMs)
            : "-"}
        </span>
        {metrics.isLive && (
          <span className="text-xs font-medium text-info-surface-foreground">
            {t("trace.metricDurationLive")}
          </span>
        )}
      </div>

      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />

      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        <span>
          <strong className="font-mono font-medium text-foreground">
            {metrics.turnCount}
          </strong>{" "}
          {t("trace.metricTurnsUnit")}
        </span>
        <span aria-hidden="true" className="text-border-hover">
          ·
        </span>
        <span>{stepParts.join(" · ")}</span>
        {metrics.anomalyCount > 0 && (
          <>
            <span aria-hidden="true" className="text-border-hover">
              ·
            </span>
            <span className="font-medium text-destructive-surface-foreground">
              {t("trace.metricAnomaliesCount", {
                count: metrics.anomalyCount,
              })}
            </span>
          </>
        )}
      </div>

      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />

      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        {metrics.hasUsage ? (
          <>
            <span
              title={t("trace.metricTokensBreakdown", {
                input: formatCompactTokens(metrics.inputTokens),
                output: formatCompactTokens(metrics.outputTokens),
              })}
              className="font-mono font-medium text-foreground"
            >
              {t("trace.turnTokensCompact", {
                tokens: formatCompactTokens(metrics.totalTokens),
              })}
            </span>
            {metrics.cacheHitRate !== null && (
              <>
                <span aria-hidden="true" className="text-border-hover">
                  ·
                </span>
                <span className="font-mono">
                  {t("trace.metricCacheHit", {
                    rate: formatPercent(metrics.cacheHitRate),
                  })}
                </span>
              </>
            )}
            {spendLabel && (
              <>
                <span aria-hidden="true" className="text-border-hover">
                  ·
                </span>
                <span className="font-mono">{spendLabel}</span>
              </>
            )}
          </>
        ) : (
          <span className="text-subtle-foreground">
            {t("trace.metricNoUsage")}
          </span>
        )}
        {metrics.latestModelId && (
          <>
            <span aria-hidden="true" className="text-border-hover">
              ·
            </span>
            <span className="max-w-44 truncate font-mono text-subtle-foreground">
              {metrics.latestModelId}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

// Renders slim overview telemetry metrics, an explicit timeline toggle, and the collapsible dual-track waterfall.
export function TraceOverviewHeader({
  metrics,
  waterfall,
  waterfallExpanded,
  onToggleWaterfall,
  selectedStepId,
  onSelectStep,
}: TraceOverviewHeaderProps) {
  const { t } = useTranslation();
  const hasWaterfall = waterfall.segments.length > 0;

  return (
    <section
      data-testid="trace-overview-header"
      className="shrink-0 border-b border-border bg-surface/50 px-5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <TraceInlineMetrics metrics={metrics} />

        {hasWaterfall && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="trace-waterfall-toggle"
            aria-expanded={waterfallExpanded}
            onClick={onToggleWaterfall}
            className="h-6 shrink-0 gap-1 px-2 text-xs font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <span>
              {t(
                waterfallExpanded ? "trace.hideTimeline" : "trace.showTimeline",
              )}
            </span>
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                waterfallExpanded && "rotate-180",
              )}
            />
          </Button>
        )}
      </div>

      {hasWaterfall && waterfallExpanded && (
        <TraceWaterfallBar
          layout={waterfall}
          selectedStepId={selectedStepId}
          onSelectStep={onSelectStep}
        />
      )}
    </section>
  );
}
