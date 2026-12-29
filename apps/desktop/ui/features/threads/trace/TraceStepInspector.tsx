/**
 * Right 60% code-grade step inspector for the Call Trace workbench.
 * Renders a header, single recessed tonal specification strip, race-free detail hydration,
 * and flat payload sections directly on `bg-background`.
 */

import type { Thread } from "@pamu/contracts";
import { cn } from "cn";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { getPermissionModeSpec } from "@/features/threads/composer/permission/permissionModes";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  formatCompactTokens,
  formatPercent,
  formatSavingsUsd,
} from "@/lib/format";
import {
  extractCopyableTracePayload,
  TraceInspectorPayload,
} from "./TraceInspectorPayload";
import { resolveTraceStepTitle, TraceStepIcon } from "./TraceStepTree";
import {
  formatTraceClockTime,
  formatTraceDuration,
  formatTraceSpend,
  type TraceStepEntry,
} from "./traceModel";
import { useTraceItemDetail } from "./useTraceItemDetail";

interface TraceStepInspectorProps {
  thread: Thread;
  step: TraceStepEntry;
  totalActiveMs: number;
  totalTurnCount: number;
}

// Single borderless metadata cell aligned inside the tonal specification strip.
function SpecCell({
  label,
  value,
  subValue,
  nowrap = true,
  copyable = false,
}: {
  label: string;
  value: string;
  subValue?: string | null;
  nowrap?: boolean;
  copyable?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="whitespace-nowrap text-xs text-subtle-foreground">
        {label}
      </dt>
      <dd className="m-0 flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1">
          <span
            title={value}
            className={cn(
              "font-mono text-sm tabular-nums text-foreground",
              nowrap ? "whitespace-nowrap" : "break-all",
            )}
          >
            {value}
          </span>
          {copyable && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={
                copied ? t("trace.copiedPayload") : t("trace.copyPayload")
              }
              onClick={() => void copy(value)}
              className="size-5 shrink-0 text-muted-foreground hover:text-foreground"
            >
              {copied ? (
                <Check className="size-3 text-success" />
              ) : (
                <Copy className="size-3" />
              )}
            </Button>
          )}
        </div>
        {subValue && (
          <span
            title={subValue}
            className="whitespace-nowrap font-mono text-xs tabular-nums text-subtle-foreground"
          >
            {subValue}
          </span>
        )}
      </dd>
    </div>
  );
}

// Renders the right-hand detail panel for the currently selected trace step.
export function TraceStepInspector({
  thread,
  step,
  totalActiveMs,
  totalTurnCount,
}: TraceStepInspectorProps) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void step.id;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [step.id]);

  const itemId = step.item?.id ?? "";
  const hasMoreDetail =
    step.item !== null &&
    (step.item.kind === "tool_call" || step.item.kind === "reasoning") &&
    step.item.hasMoreDetail;

  const { entry: detailEntry, retry: retryDetail } = useTraceItemDetail(
    thread.id,
    step.turnId,
    itemId,
    hasMoreDetail,
  );

  const title = resolveTraceStepTitle(step, t);
  const windowLabel =
    step.completedAt !== null
      ? `${formatTraceClockTime(step.startedAt)} → ${formatTraceClockTime(step.completedAt)}`
      : `${formatTraceClockTime(step.startedAt)} → ${t("trace.metricDurationLive")}`;
  const sharePercent =
    totalActiveMs > 0
      ? Math.min(100, Math.round((step.durationMs / totalActiveMs) * 1000) / 10)
      : 0;
  const exitCode =
    step.item?.kind === "tool_call" && typeof step.item.exitCode === "number"
      ? step.item.exitCode
      : null;
  const callId = step.item?.kind === "tool_call" ? step.item.callId : null;
  const modelLabel = step.usage?.modelId ?? step.turn.modelId ?? "-";

  return (
    <div
      ref={scrollRef}
      data-testid="trace-step-inspector"
      className="min-h-0 overflow-y-auto overscroll-y-contain bg-background px-6 py-5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-surface">
            <TraceStepIcon step={step} />
          </span>
          <div className="min-w-0">
            <h2 className="m-0 truncate text-lg font-semibold text-foreground">
              {title}
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
              <span
                className={cn(
                  "font-medium",
                  step.isAnomaly
                    ? "text-destructive-surface-foreground"
                    : step.status === "running"
                      ? "text-info-surface-foreground"
                      : "text-muted-foreground",
                )}
              >
                {step.status === "failed"
                  ? t("trace.statusFailed")
                  : step.status === "running"
                    ? t("trace.statusRunning")
                    : step.status === "interrupted"
                      ? t("trace.statusInterrupted")
                      : t("trace.statusCompleted")}
              </span>
              {exitCode !== null && (
                <span className="font-mono tabular-nums">
                  {t("trace.exitCode", { code: exitCode })}
                </span>
              )}
            </div>
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            void copy(
              extractCopyableTracePayload(
                step,
                detailEntry?.status === "loaded" ? detailEntry.detail : null,
              ),
            )
          }
          className="shrink-0 gap-1.5"
        >
          {copied ? <Check className="text-success" /> : <Copy />}
          <span>
            {copied ? t("trace.copiedPayload") : t("trace.copyPayload")}
          </span>
        </Button>
      </div>

      <dl className="m-0 mt-4 flex flex-wrap items-start gap-x-7 gap-y-3 rounded-xl bg-surface px-4 py-3">
        <SpecCell label={t("trace.metaWindow")} value={windowLabel} />
        <SpecCell
          label={t("trace.metaDuration")}
          value={
            step.status === "running"
              ? t("trace.statusRunning")
              : formatTraceDuration(step.durationMs)
          }
          subValue={
            totalActiveMs > 0
              ? t("trace.timelineShare", { percent: sharePercent })
              : null
          }
        />
        <SpecCell
          label={t("trace.metaTurnAndModel")}
          value={`#${step.turnOrdinal}`}
          subValue={modelLabel}
        />
        {callId ? (
          <SpecCell
            label={t("trace.metaCallId")}
            value={callId}
            nowrap={false}
            copyable
          />
        ) : step.usage ? (
          <SpecCell
            label={t("trace.metaTokens")}
            value={formatCompactTokens(step.usage.tokens.totalTokens)}
            subValue={t("trace.metricTokensBreakdown", {
              input: formatCompactTokens(step.usage.tokens.inputTokens),
              output: formatCompactTokens(step.usage.tokens.outputTokens),
            })}
          />
        ) : (
          <SpecCell
            label={t("trace.metaPermission")}
            value={t(getPermissionModeSpec(step.turn.permissionMode).titleKey)}
          />
        )}
        {step.usage && step.kind === "user_turn" && (
          <>
            <SpecCell
              label={
                step.usage.cacheHitRate !== null
                  ? t("trace.metricCacheHit", {
                      rate: formatPercent(step.usage.cacheHitRate),
                    })
                  : t("trace.metaTokens")
              }
              value={t("trace.metaTokenCache", {
                read: formatCompactTokens(step.usage.tokens.cacheReadTokens),
                write: formatCompactTokens(step.usage.tokens.cacheWriteTokens),
              })}
            />
            <SpecCell
              label={t("trace.metaCost")}
              value={formatTraceSpend(
                step.usage.costNanodollars,
                step.usage.costConfidence,
                t("trace.metricUnpriced"),
              )}
              subValue={
                step.usage.cacheSavingsNanodollars > 0
                  ? t("trace.metaCacheSavings", {
                      amount: `~${formatSavingsUsd(step.usage.cacheSavingsNanodollars)}`,
                    })
                  : null
              }
            />
          </>
        )}
      </dl>

      <TraceInspectorPayload
        thread={thread}
        step={step}
        totalTurnCount={totalTurnCount}
        detailEntry={detailEntry}
        onRetryDetail={retryDetail}
      />
    </div>
  );
}
