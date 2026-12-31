/**
 * Tonal top header band for the Call Trace workbench.
 * Aligns a single-row inline tabular telemetry strip with CJK-IME-safe search,
 * anomaly filtering, optional external chat ID copy, manual refresh, and dual-track waterfall.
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
  onSearchCompositionChange?: (composing: boolean, value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onlyAnomalies: boolean;
  onToggleAnomalies: () => void;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
  nativeSession: string | null;
  loading?: boolean;
  refreshing: boolean;
  onRefresh: () => void;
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

// Renders overview metrics, aligned filter/action controls, and the embedded dual-track waterfall.
export function TraceOverviewHeader({
  metrics,
  waterfall,
  searchQuery,
  onSearchQueryChange,
  onSearchCompositionChange,
  searchInputRef,
  onlyAnomalies,
  onToggleAnomalies,
  selectedStepId,
  onSelectStep,
  nativeSession,
  loading = false,
  refreshing,
  onRefresh,
}: TraceOverviewHeaderProps) {
  const { t } = useTranslation();
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());

  const handleCopyNativeSession = () => {
    if (!nativeSession) return;
    void writeClipboardText(nativeSession).then((ok) => {
      if (ok) appToast.success(t("trace.copiedExternalSession"));
    });
  };

  return (
    <section className="shrink-0 border-b border-border bg-surface/50 px-5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <TraceInlineMetrics metrics={metrics} />

        <div className="flex shrink-0 items-center gap-1.5">
          <AppInputGroup className="h-7 w-52 rounded-md md:w-64">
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
              onCompositionStart={(event) => {
                imeGuardRef.current.onCompositionStart();
                onSearchCompositionChange?.(true, event.currentTarget.value);
              }}
              onCompositionEnd={(event) => {
                imeGuardRef.current.onCompositionEnd();
                onSearchCompositionChange?.(false, event.currentTarget.value);
              }}
              onKeyDown={(event) =>
                handleImeSafeSearchEscape(
                  event,
                  searchQuery,
                  () => onSearchQueryChange(""),
                  imeGuardRef.current,
                )
              }
              className="text-sm"
            />
            {searchQuery.length > 0 && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("trace.clearSearch")}
                  onClick={() => {
                    onSearchCompositionChange?.(false, "");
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
            size="default"
            data-testid="trace-anomalies-toggle"
            aria-pressed={onlyAnomalies}
            onClick={onToggleAnomalies}
            className="gap-1.5 px-2.5"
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
                    size="icon-md"
                    data-testid="trace-copy-native-session"
                    aria-label={t("trace.copyExternalSession")}
                    onClick={handleCopyNativeSession}
                    className="text-muted-foreground hover:text-foreground"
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
                  size="icon-md"
                  data-testid="trace-refresh"
                  aria-label={t("trace.refresh")}
                  disabled={loading || refreshing}
                  onClick={onRefresh}
                  className="text-muted-foreground hover:text-foreground"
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
