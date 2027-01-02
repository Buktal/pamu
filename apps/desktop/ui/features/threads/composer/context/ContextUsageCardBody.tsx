/**
 * 14px SVG context-usage ring icon and 320px hover preview card body showing real token occupancy,
 * cumulative thread usage buckets, cache hit rate, passive remaining quota windows, and footer actions.
 */

import type {
  ContextUsage,
  QuotaWindowSlot,
  ThreadUsageSummary,
} from "@pamu/contracts";
import { cn } from "cn";
import { clamp } from "es-toolkit";
import { ChevronRight, Minimize2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { Progress } from "@/components/ui/progress";
import { useRelativeTimeNow } from "@/lib/clock";
import {
  type ComposerCompactionState,
  type ContextUsageRingModel,
  formatCompactTokenCount,
} from "./contextUsageModel";
import { ThreadUsagePopoverSection } from "./ThreadUsagePopoverSection";

const RING_RADIUS = 10;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

// Maps remaining quota ratio (0..100) to semantic progress fill class.
function quotaRemainingIndicatorClass(remaining: number | null): string {
  if (remaining === null)
    return "[&_[data-slot=progress-indicator]]:bg-subtle-foreground";
  if (remaining <= 15)
    return "[&_[data-slot=progress-indicator]]:bg-destructive";
  if (remaining <= 35) return "[&_[data-slot=progress-indicator]]:bg-warning";
  return "[&_[data-slot=progress-indicator]]:bg-primary";
}

// Maps semantic context ring tone to a foreground text class inherited by SVG stroke-current.
function ringToneClass(tone: ContextUsageRingModel["tone"]): string {
  if (tone === "critical") return "text-destructive-surface-foreground";
  if (tone === "warning") return "text-warning-surface-foreground";
  if (tone === "pending") return "text-subtle-foreground";
  return "text-muted-foreground";
}

// Maps semantic context ring tone to a Progress indicator fill class from App.css tokens.
function barToneIndicatorClass(tone: ContextUsageRingModel["tone"]): string {
  if (tone === "critical")
    return "[&_[data-slot=progress-indicator]]:bg-destructive";
  if (tone === "warning")
    return "[&_[data-slot=progress-indicator]]:bg-warning";
  if (tone === "pending")
    return "[&_[data-slot=progress-indicator]]:bg-subtle-foreground";
  return "[&_[data-slot=progress-indicator]]:bg-primary";
}

// Formats a quota window reset timestamp compactly (`HH:mm` today, else short month/day).
function formatQuotaResetStamp(
  resetAtMs: number | null,
  locale: string,
  nowMs: number,
): string | null {
  if (resetAtMs === null || !Number.isFinite(resetAtMs)) return null;
  const target = new Date(resetAtMs);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) {
    return target.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  return target.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

// Renders passive remaining-quota window progress bars when reported by the active instance.
function ContextQuotaWindowsSection({
  windows,
}: {
  windows: readonly QuotaWindowSlot[];
}) {
  const { t, i18n } = useTranslation();
  const nowMs = useRelativeTimeNow();
  const colsClass =
    windows.length >= 3
      ? "grid-cols-3"
      : windows.length === 2
        ? "grid-cols-2"
        : "grid-cols-1";

  return (
    <div
      data-testid="context-popover-quota-windows"
      className="flex flex-col gap-2.5 border-t border-border-subtle pt-3"
    >
      <span className="text-base font-medium text-foreground">
        {t("usage.popoverRemainingQuotaTitle")}
      </span>
      <div className={cn("grid gap-3", colsClass)}>
        {windows.map((slot) => {
          const remaining =
            slot.usedPercent !== null
              ? 100 - clamp(Math.round(slot.usedPercent), 0, 100)
              : null;
          const resetStamp = formatQuotaResetStamp(
            slot.resetAtMs,
            i18n.language,
            nowMs,
          );
          const barToneClass = quotaRemainingIndicatorClass(remaining);
          return (
            <div key={slot.windowId} className="flex min-w-0 flex-col gap-1">
              <span className="truncate text-sm text-muted-foreground">
                {slot.label}
              </span>
              <span
                title={
                  remaining !== null && resetStamp
                    ? `${remaining}% · ${resetStamp}`
                    : undefined
                }
                className="flex min-w-0 flex-wrap items-baseline gap-x-1 font-mono text-xs tabular-nums text-foreground"
              >
                <span className="shrink-0">
                  {remaining !== null ? `${remaining}%` : "—"}
                </span>
                {resetStamp && (
                  <span className="truncate text-subtle-foreground">
                    · {resetStamp}
                  </span>
                )}
              </span>
              <Progress
                value={remaining ?? 0}
                aria-label={slot.label}
                className={cn(
                  "w-full gap-0 [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:rounded-full [&_[data-slot=progress-track]]:bg-surface [&_[data-slot=progress-indicator]]:rounded-full",
                  barToneClass,
                )}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Renders the compact bottom action footer for context compaction and full usage navigation.
function ContextPopoverFooter({
  compactSupported,
  canTriggerCompact,
  hasCompletedTurns,
  activeTurnRunning,
  compactionState,
  disabled,
  busy,
  onCompact,
  onCancelCompaction,
  onOpenFullStats,
}: {
  compactSupported: boolean;
  canTriggerCompact: boolean;
  hasCompletedTurns: boolean;
  activeTurnRunning: boolean;
  compactionState: ComposerCompactionState;
  disabled: boolean;
  busy: boolean;
  onCompact: () => void;
  onCancelCompaction?: () => void;
  onOpenFullStats?: () => void;
}) {
  const { t } = useTranslation();
  if (!compactSupported && !onOpenFullStats) return null;

  return (
    <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5">
      <div className="flex items-center justify-between gap-2">
        {compactSupported ? (
          compactionState === "idle" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="context-popover-compact-button"
              disabled={!canTriggerCompact}
              onClick={onCompact}
              className="gap-1.5 px-2 text-muted-foreground hover:text-foreground"
            >
              {busy ? <AppSpinner /> : <Minimize2 className="size-3.5" />}
              <span>
                {activeTurnRunning
                  ? t("composer.contextCompactQueueAction")
                  : t("composer.contextCompactAction")}
              </span>
            </Button>
          ) : onCancelCompaction ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="context-popover-cancel-button"
              disabled={disabled || busy}
              onClick={onCancelCompaction}
              className="gap-1.5 px-2 text-muted-foreground hover:text-foreground"
            >
              {busy ? <AppSpinner /> : <X className="size-3.5" />}
              <span>{t("composer.contextCompactCancelAction")}</span>
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {compactionState === "queued"
                ? t("composer.contextCompactQueuedHint")
                : t("composer.contextCompactRunningHint")}
            </span>
          )
        ) : (
          <span />
        )}

        {onOpenFullStats && (
          <Pressable
            type="button"
            data-testid="popover-view-full-stats"
            onClick={onOpenFullStats}
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-1 text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("usage.popoverViewFullStats")}</span>
            <ChevronRight className="size-3.5" />
          </Pressable>
        )}
      </div>
      {compactSupported &&
        compactionState === "idle" &&
        !hasCompletedTurns &&
        !activeTurnRunning && (
          <p className="m-0 px-2 text-xs text-subtle-foreground">
            {t("composer.contextCompactEmptyHint")}
          </p>
        )}
    </div>
  );
}

// Renders the refined 14px circular SVG progress ring representing reported context window occupancy.
export function ContextUsageRingIcon({
  model,
  running,
}: {
  model: ContextUsageRingModel;
  running: boolean;
}) {
  if (running) {
    return <AppSpinner className="size-3.5 text-muted-foreground" />;
  }
  const hasKnownRatio = model.ratio !== null;
  const isDashedRing = !hasKnownRatio || model.tone === "pending";
  const dashOffset = hasKnownRatio
    ? RING_CIRCUMFERENCE * (1 - (model.ratio as number))
    : 0;

  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="size-3.5 -rotate-90"
      data-testid="context-usage-ring-svg"
    >
      <circle
        cx="12"
        cy="12"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="4"
        opacity="0.25"
        className={cn("stroke-current", ringToneClass(model.tone))}
      />
      <circle
        cx="12"
        cy="12"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="4"
        opacity="0.7"
        strokeLinecap="round"
        strokeDasharray={isDashedRing ? "4 4" : String(RING_CIRCUMFERENCE)}
        strokeDashoffset={isDashedRing ? 0 : dashOffset}
        className={cn(
          "stroke-current transition-[stroke-dashoffset] motion-reduce:transition-none",
          ringToneClass(model.tone),
        )}
      />
    </svg>
  );
}

export interface ContextUsagePopoverBodyProps {
  usage: ContextUsage | null;
  pending: boolean;
  model: ContextUsageRingModel | null;
  compactSupported: boolean;
  hasCompletedTurns: boolean;
  activeTurnRunning: boolean;
  compactionState: ComposerCompactionState;
  disabled?: boolean;
  busy?: boolean;
  onCompact: () => void;
  onCancelCompaction?: () => void;
  threadUsage?: ThreadUsageSummary | null;
  threadUsageLoading?: boolean;
  quotaWindows?: readonly QuotaWindowSlot[];
  onOpenFullStats?: () => void;
}

// Renders the 320px hover preview card interior showing capacity, breakdown, quota, and footer actions.
export function ContextUsagePopoverBody({
  usage,
  pending,
  model,
  compactSupported,
  hasCompletedTurns,
  activeTurnRunning,
  compactionState,
  disabled = false,
  busy = false,
  onCompact,
  onCancelCompaction,
  threadUsage,
  threadUsageLoading = false,
  quotaWindows,
  onOpenFullStats,
}: ContextUsagePopoverBodyProps) {
  const { t } = useTranslation();
  const usedLabel = usage ? formatCompactTokenCount(usage.usedTokens) : null;
  const maxLabel =
    usage && usage.maxTokens !== null
      ? formatCompactTokenCount(usage.maxTokens)
      : null;
  const canTriggerCompact =
    compactSupported &&
    !disabled &&
    !busy &&
    (hasCompletedTurns || activeTurnRunning) &&
    compactionState === "idle";

  return (
    <div
      data-testid="context-usage-popover"
      className="flex w-80 flex-col gap-3 p-3.5"
    >
      {usage !== null && model !== null && usedLabel !== null && (
        <div className="space-y-2.5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-base font-medium text-foreground">
              {t("composer.contextUsageTitle")}
            </span>
            {pending && (
              <span
                data-testid="context-usage-pending-badge"
                className="shrink-0 text-xs text-subtle-foreground"
              >
                · {t("composer.contextUsagePendingBadge")}
              </span>
            )}
            <span
              data-testid="context-usage-summary"
              className="ml-auto shrink-0 text-right font-mono text-sm text-muted-foreground tabular-nums"
            >
              {maxLabel !== null && model.percent !== null
                ? t("composer.contextUsageTokensRatio", {
                    used: usedLabel,
                    max: maxLabel,
                    percent: model.percent,
                  })
                : t("composer.contextUsageTokensOnly", { used: usedLabel })}
            </span>
          </div>

          {model.ratio !== null && (
            <Progress
              value={Math.round(model.ratio * 100)}
              aria-label={t("composer.contextUsageTitle")}
              className={cn(
                "w-full gap-0 [&_[data-slot=progress-track]]:h-2 [&_[data-slot=progress-track]]:rounded-full [&_[data-slot=progress-track]]:bg-surface [&_[data-slot=progress-indicator]]:min-w-2 [&_[data-slot=progress-indicator]]:rounded-full [&_[data-slot=progress-indicator]]:transition-[width]",
                barToneIndicatorClass(model.tone),
              )}
            />
          )}
          {pending && (
            <p className="m-0 text-sm leading-snug text-subtle-foreground">
              {t("composer.contextUsagePendingHint")}
            </p>
          )}
        </div>
      )}

      {threadUsage !== undefined && (
        <ThreadUsagePopoverSection
          summary={threadUsage ?? null}
          loading={threadUsageLoading}
        />
      )}

      {quotaWindows && quotaWindows.length > 0 && (
        <ContextQuotaWindowsSection windows={quotaWindows} />
      )}

      <ContextPopoverFooter
        compactSupported={compactSupported}
        canTriggerCompact={canTriggerCompact}
        hasCompletedTurns={hasCompletedTurns}
        activeTurnRunning={activeTurnRunning}
        compactionState={compactionState}
        disabled={disabled}
        busy={busy}
        onCompact={onCompact}
        onCancelCompaction={onCancelCompaction}
        onOpenFullStats={onOpenFullStats}
      />
    </div>
  );
}
