/**
 * Right-side step inspector for the Call Trace workbench.
 * Renders a compact sticky header with step navigation and copy action,
 * a flat edge-to-edge hairline-divided metadata strip, race-free detail hydration,
 * and full-width payload sections directly on `bg-background`.
 */

import type { Thread } from "@pamu/contracts";
import { cn } from "cn";
import { Check, ChevronDown, ChevronUp, Copy } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { getPermissionModeSpec } from "@/features/threads/composer/permission/permissionModes";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  formatCompactTokens,
  formatPercent,
  formatSavingsUsd,
} from "@/lib/format";
import { TraceInspectorPayload } from "./TraceInspectorPayload";
import { resolveTraceStepTitle, TraceStepIcon } from "./TraceStepTree";
import {
  extractCopyableTracePayload,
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
  stepPosition?: { index: number; total: number };
  onSelectPreviousStep?: () => void;
  onSelectNextStep?: () => void;
}

// Single borderless metadata item aligned inside the edge-to-edge specification strip.
function SpecCell({
  label,
  value,
  inlineSubValue,
  subValue,
  nowrap = true,
  copyable = false,
}: {
  label: string;
  value: string;
  inlineSubValue?: string | null;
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
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span
            title={value}
            className={cn(
              "font-mono text-sm tabular-nums text-foreground",
              nowrap ? "whitespace-nowrap" : "break-all",
            )}
          >
            {value}
          </span>
          {inlineSubValue && (
            <span
              title={inlineSubValue}
              className="truncate font-mono text-xs tabular-nums text-subtle-foreground"
            >
              {inlineSubValue}
            </span>
          )}
          {copyable && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={
                copied ? t("trace.copiedPayload") : t("trace.copyPayload")
              }
              onClick={() => void copy(value)}
              className="size-5 shrink-0 self-center text-muted-foreground hover:text-foreground"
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

// Compact pinned top bar showing step identity, status, step-by-step navigation, and copy CTA.
function TraceInspectorHeader({
  step,
  title,
  exitCode,
  getCopyText,
  stepPosition,
  onSelectPreviousStep,
  onSelectNextStep,
}: {
  step: TraceStepEntry;
  title: string;
  exitCode: number | null;
  getCopyText: () => string;
  stepPosition?: { index: number; total: number };
  onSelectPreviousStep?: () => void;
  onSelectNextStep?: () => void;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();
  const statusLabel =
    step.kind === "permission_rule_audit" &&
    step.item?.kind === "permission_rule_audit"
      ? step.item.effect === "deny"
        ? t("trace.statusRuleDenied")
        : t("trace.statusRuleAllowed")
      : step.status === "failed"
        ? t("trace.statusFailed")
        : step.status === "running"
          ? t("trace.statusRunning")
          : step.status === "interrupted"
            ? t("trace.statusInterrupted")
            : t("trace.statusCompleted");
  const showNav = Boolean(
    stepPosition &&
      stepPosition.total > 1 &&
      (onSelectPreviousStep || onSelectNextStep),
  );

  return (
    <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-background px-5 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <TraceStepIcon step={step} />
        <h2 className="m-0 truncate text-base font-semibold text-foreground">
          {title}
        </h2>
        <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
          #{step.turnOrdinal}
        </span>
        <span aria-hidden="true" className="text-border-hover">
          ·
        </span>
        <span
          className={cn(
            "shrink-0 text-xs font-medium",
            step.isAnomaly
              ? "text-destructive-surface-foreground"
              : step.status === "running"
                ? "text-info-surface-foreground"
                : "text-subtle-foreground",
          )}
        >
          {statusLabel}
        </span>
        {exitCode !== null && (
          <>
            <span aria-hidden="true" className="text-border-hover">
              ·
            </span>
            <span
              className={cn(
                "shrink-0 font-mono text-xs tabular-nums",
                exitCode !== 0
                  ? "text-destructive-surface-foreground"
                  : "text-subtle-foreground",
              )}
            >
              {t("trace.exitCode", { code: exitCode })}
            </span>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {showNav && stepPosition && (
          <div className="flex items-center gap-0.5 pr-1">
            <span className="mr-1 font-mono text-xs tabular-nums text-subtle-foreground">
              {stepPosition.index}/{stepPosition.total}
            </span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-md"
                    data-testid="trace-inspector-prev"
                    aria-label={t("trace.previousStep")}
                    disabled={!onSelectPreviousStep}
                    onClick={onSelectPreviousStep}
                    className="text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <ChevronUp className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">{t("trace.previousStep")}</span>
              </AppTooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-md"
                    data-testid="trace-inspector-next"
                    aria-label={t("trace.nextStep")}
                    disabled={!onSelectNextStep}
                    onClick={onSelectNextStep}
                    className="text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <ChevronDown className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">{t("trace.nextStep")}</span>
              </AppTooltipContent>
            </Tooltip>
          </div>
        )}

        <Button
          type="button"
          variant="outline"
          size="default"
          onClick={() => void copy(getCopyText())}
          className="shrink-0 gap-1.5 px-2.5"
        >
          {copied ? (
            <Check className="size-3.5 text-success" />
          ) : (
            <Copy className="size-3.5" />
          )}
          <span>
            {copied ? t("trace.copiedPayload") : t("trace.copyPayload")}
          </span>
        </Button>
      </div>
    </header>
  );
}

// Flat edge-to-edge metadata strip keeping timestamps untruncated without nested boxes.
function TraceInspectorSpecStrip({
  step,
  totalActiveMs,
}: {
  step: TraceStepEntry;
  totalActiveMs: number;
}) {
  const { t } = useTranslation();
  const windowLabel =
    step.completedAt !== null
      ? `${formatTraceClockTime(step.startedAt)} → ${formatTraceClockTime(step.completedAt)}`
      : `${formatTraceClockTime(step.startedAt)} → ${t("trace.metricDurationLive")}`;
  const sharePercent =
    totalActiveMs > 0
      ? Math.min(100, Math.round((step.durationMs / totalActiveMs) * 1000) / 10)
      : 0;
  const callId = step.item?.kind === "tool_call" ? step.item.callId : null;
  const modelLabel = step.usage?.modelId ?? step.turn.modelId ?? "-";
  const showSpend =
    step.usage !== null &&
    step.usage.costNanodollars !== null &&
    step.usage.costConfidence !== "unknown";

  return (
    <dl
      data-testid="trace-inspector-specs"
      className="mx-5 mt-4 mb-0 flex flex-wrap items-start gap-x-5 gap-y-2 rounded-xl bg-surface px-4 py-3"
    >
      <SpecCell label={t("trace.metaWindow")} value={windowLabel} />
      <SpecCell
        label={t("trace.metaDuration")}
        value={
          step.status === "running"
            ? t("trace.statusRunning")
            : formatTraceDuration(step.durationMs)
        }
        inlineSubValue={
          totalActiveMs > 0
            ? t("trace.timelineShare", { percent: sharePercent })
            : null
        }
      />
      <SpecCell label={t("trace.metaModel")} value={modelLabel} />
      {callId ? (
        <SpecCell
          label={t("trace.metaCallId")}
          value={callId}
          nowrap={false}
          copyable
        />
      ) : step.usage && step.kind === "user_turn" ? (
        <SpecCell
          label={t("trace.metaTokens")}
          value={formatCompactTokens(step.usage.tokens.totalTokens)}
          inlineSubValue={t("trace.metricTokensBreakdown", {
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
                : t("trace.metaCache")
            }
            value={t("trace.metaTokenCache", {
              read: formatCompactTokens(step.usage.tokens.cacheReadTokens),
              write: formatCompactTokens(step.usage.tokens.cacheWriteTokens),
            })}
          />
          {showSpend && (
            <SpecCell
              label={t("trace.metaCost")}
              value={formatTraceSpend(
                step.usage.costNanodollars,
                step.usage.costConfidence,
                t("trace.metricUnpriced"),
              )}
              inlineSubValue={
                step.usage.cacheSavingsNanodollars > 0
                  ? t("trace.metaCacheSavings", {
                      amount: `~${formatSavingsUsd(step.usage.cacheSavingsNanodollars)}`,
                    })
                  : null
              }
            />
          )}
        </>
      )}
    </dl>
  );
}

// Renders the right-hand detail panel for the currently selected trace step.
export function TraceStepInspector({
  thread,
  step,
  totalActiveMs,
  totalTurnCount,
  stepPosition,
  onSelectPreviousStep,
  onSelectNextStep,
}: TraceStepInspectorProps) {
  const { t } = useTranslation();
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

  const isItemTerminal = step.status !== "running" && step.completedAt !== null;
  const { entry: detailEntry, retry: retryDetail } = useTraceItemDetail(
    thread.id,
    step.turnId,
    itemId,
    hasMoreDetail,
    isItemTerminal,
  );

  const title = resolveTraceStepTitle(step, t);
  const exitCode =
    step.item?.kind === "tool_call" && typeof step.item.exitCode === "number"
      ? step.item.exitCode
      : null;

  return (
    <div
      data-testid="trace-step-inspector"
      className="@container/inspector flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <TraceInspectorHeader
        key={step.id}
        step={step}
        title={title}
        exitCode={exitCode}
        getCopyText={() =>
          extractCopyableTracePayload(
            step,
            detailEntry?.status === "loaded" ? detailEntry.detail : null,
          )
        }
        stepPosition={stepPosition}
        onSelectPreviousStep={onSelectPreviousStep}
        onSelectNextStep={onSelectNextStep}
      />

      <div
        ref={scrollRef}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain"
      >
        <TraceInspectorSpecStrip
          key={step.id}
          step={step}
          totalActiveMs={totalActiveMs}
        />
        <div className="w-full min-w-0 px-5 py-4">
          <TraceInspectorPayload
            key={step.id}
            thread={thread}
            step={step}
            totalTurnCount={totalTurnCount}
            detailEntry={detailEntry}
            onRetryDetail={retryDetail}
          />
        </div>
      </div>
    </div>
  );
}
