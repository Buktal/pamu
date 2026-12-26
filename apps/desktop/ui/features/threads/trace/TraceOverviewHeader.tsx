/**
 * Tonal top header band for the Call Trace workbench.
 * Pairs a borderless 4-metric tabular summary strip, AppInputGroup CJK-IME-safe search and
 * anomaly filter bar, optional external chat ID copy, manual refresh, and dual-track waterfall.
 */

import { cn } from "cn";
import { AlertTriangle, Hash, RefreshCw, Search, X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { writeClipboardText } from "@/lib/clipboard";
import { formatCompactTokens, formatPercent } from "@/lib/format";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
  type ImeCompositionGuard,
} from "@/lib/ime";
import { appToast } from "@/state";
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
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onlyAnomalies: boolean;
  onToggleAnomalies: () => void;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
  nativeSession: string | null;
  refreshing: boolean;
  onRefresh: () => void;
}

// Single hairline-separated KPI cell inside the borderless overview strip.
function MetricCell({
  label,
  value,
  secondary,
  liveDot = false,
  dangerSecondary = false,
  className,
}: {
  label: string;
  value: string;
  secondary?: string | null;
  liveDot?: boolean;
  dangerSecondary?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn("flex min-w-0 flex-col gap-0.5 px-4 first:pl-0", className)}
    >
      <span className="truncate text-xs text-subtle-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-1.5">
        {liveDot && (
          <span
            aria-hidden="true"
            className="size-2 shrink-0 animate-pulse rounded-full bg-info motion-reduce:animate-none"
          />
        )}
        <span className="truncate font-mono text-lg font-semibold tabular-nums text-foreground">
          {value}
        </span>
      </div>
      {secondary && (
        <span
          className={cn(
            "truncate font-mono text-xs tabular-nums",
            dangerSecondary
              ? "text-destructive-surface-foreground"
              : "text-subtle-foreground",
          )}
        >
          {secondary}
        </span>
      )}
    </div>
  );
}

// Renders overview metrics, search/filter controls, and the embedded dual-track flame timeline.
export function TraceOverviewHeader({
  metrics,
  waterfall,
  searchQuery,
  onSearchQueryChange,
  searchInputRef,
  onlyAnomalies,
  onToggleAnomalies,
  selectedStepId,
  onSelectStep,
  nativeSession,
  refreshing,
  onRefresh,
}: TraceOverviewHeaderProps) {
  const { t } = useTranslation();
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());

  const stepSummaryParts = [
    t("trace.metricToolsCount", { count: metrics.toolCallCount }),
  ];
  if (metrics.subagentCount > 0) {
    stepSummaryParts.push(
      t("trace.metricSubagentsCount", { count: metrics.subagentCount }),
    );
  }
  if (metrics.anomalyCount > 0) {
    stepSummaryParts.push(
      t("trace.metricAnomaliesCount", { count: metrics.anomalyCount }),
    );
  }

  const cachePrimary =
    metrics.cacheHitRate !== null
      ? t("trace.metricCacheHit", {
          rate: formatPercent(metrics.cacheHitRate),
        })
      : metrics.hasUsage
        ? formatTraceSpend(
            metrics.costNanodollars,
            metrics.costConfidence,
            t("trace.metricUnpriced"),
          )
        : t("trace.metricNoUsage");

  const cacheSecondary =
    metrics.cacheHitRate !== null && metrics.hasUsage
      ? formatTraceSpend(
          metrics.costNanodollars,
          metrics.costConfidence,
          t("trace.metricUnpriced"),
        )
      : metrics.latestModelId;

  const handleCopyNativeSession = () => {
    if (!nativeSession) return;
    void writeClipboardText(nativeSession).then((ok) => {
      if (ok) appToast.success(t("trace.copiedExternalSession"));
    });
  };

  return (
    <section className="shrink-0 border-b border-border bg-surface/60 px-5 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="grid min-w-0 flex-1 grid-cols-2 divide-x divide-border lg:grid-cols-4">
          <MetricCell
            label={t("trace.metricDuration")}
            value={
              metrics.turnCount > 0
                ? formatTraceDuration(metrics.activeDurationMs)
                : "-"
            }
            secondary={metrics.isLive ? t("trace.metricDurationLive") : null}
            liveDot={metrics.isLive}
          />
          <MetricCell
            label={t("trace.metricTurnsAndSteps")}
            value={String(metrics.turnCount)}
            secondary={stepSummaryParts.join(" · ")}
            dangerSecondary={metrics.anomalyCount > 0}
          />
          <MetricCell
            label={t("trace.metricTokens")}
            value={
              metrics.hasUsage ? formatCompactTokens(metrics.totalTokens) : "-"
            }
            secondary={
              metrics.hasUsage
                ? t("trace.metricTokensBreakdown", {
                    input: formatCompactTokens(metrics.inputTokens),
                    output: formatCompactTokens(metrics.outputTokens),
                  })
                : null
            }
          />
          <MetricCell
            label={t("trace.metricCacheAndSpend")}
            value={cachePrimary}
            secondary={cacheSecondary}
          />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <AppInputGroup className="h-7 w-48 rounded-md md:w-56">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              ref={searchInputRef}
              type="text"
              role="searchbox"
              data-testid="trace-search-input"
              value={searchQuery}
              spellCheck={false}
              autoComplete="off"
              aria-label={t("trace.searchLabel")}
              placeholder={t("trace.searchPlaceholder")}
              onChange={(event) => onSearchQueryChange(event.target.value)}
              onCompositionStart={() =>
                imeGuardRef.current.onCompositionStart()
              }
              onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
              onKeyDown={(event) => {
                if (imeGuardRef.current.isComposingOrRecentlyEnded()) return;
                handleImeSafeSearchEscape(event, searchQuery, () =>
                  onSearchQueryChange(""),
                );
              }}
              className="text-sm"
            />
            {searchQuery.length > 0 && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("trace.clearSearch")}
                  onClick={() => {
                    onSearchQueryChange("");
                    searchInputRef.current?.focus();
                  }}
                  className="text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <X className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </AppInputGroup>

          <Button
            type="button"
            variant={onlyAnomalies ? "secondary" : "outline"}
            size="sm"
            data-testid="trace-anomalies-toggle"
            aria-pressed={onlyAnomalies}
            onClick={onToggleAnomalies}
            className="h-7 gap-1.5 px-2.5 text-sm"
          >
            <AlertTriangle
              className={cn(
                "size-3.5",
                metrics.anomalyCount > 0 || onlyAnomalies
                  ? "text-destructive-surface-foreground"
                  : "text-muted-foreground",
              )}
            />
            <span>{t("trace.anomaliesOnly")}</span>
            {metrics.anomalyCount > 0 && (
              <span className="font-mono text-xs tabular-nums text-destructive-surface-foreground">
                {metrics.anomalyCount}
              </span>
            )}
          </Button>

          {nativeSession && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    data-testid="trace-copy-native-session"
                    aria-label={t("trace.copyExternalSession")}
                    onClick={handleCopyNativeSession}
                    className="size-7 text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <Hash className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">
                  {t("trace.copyExternalSession")}
                </span>
              </AppTooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  data-testid="trace-refresh"
                  aria-label={t("trace.refresh")}
                  disabled={refreshing}
                  onClick={onRefresh}
                  className="size-7 text-muted-foreground hover:text-foreground"
                />
              }
            >
              <RefreshCw
                className={cn(
                  "size-3.5",
                  refreshing && "animate-spin motion-reduce:animate-none",
                )}
              />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("trace.refresh")}</span>
            </AppTooltipContent>
          </Tooltip>
        </div>
      </div>

      <TraceWaterfallBar
        layout={waterfall}
        selectedStepId={selectedStepId}
        onSelectStep={onSelectStep}
      />
    </section>
  );
}
