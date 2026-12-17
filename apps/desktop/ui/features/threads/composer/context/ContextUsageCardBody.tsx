/**
 * 14px SVG context-usage ring icon and 320px hover preview card body showing real token occupancy,
 * cumulative thread usage buckets, cache hit rate, honest 3-state cost confidence, and compaction CTA.
 */

import type { ContextUsage, ThreadUsageSummary } from "@pamu/contracts";
import { cn } from "cn";
import { Minimize2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import type {
  ComposerCompactionState,
  ContextUsageRingModel,
} from "../ContextUsageButton";
import { formatCompactTokenCount } from "../ContextUsageButton";
import { ThreadUsagePopoverSection } from "../ThreadUsagePopoverSection";

const RING_RADIUS = 5.25;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

// Maps semantic context ring tone to a foreground text class inherited by SVG stroke-current.
function ringToneClass(tone: ContextUsageRingModel["tone"]): string {
  if (tone === "critical") return "text-destructive";
  if (tone === "warning") return "text-warning";
  if (tone === "pending") return "text-subtle-foreground";
  return "text-info";
}

// Maps semantic context ring tone to a Progress indicator fill class from App.css tokens.
function barToneIndicatorClass(tone: ContextUsageRingModel["tone"]): string {
  if (tone === "critical")
    return "[&_[data-slot=progress-indicator]]:bg-destructive";
  if (tone === "warning")
    return "[&_[data-slot=progress-indicator]]:bg-warning";
  if (tone === "pending")
    return "[&_[data-slot=progress-indicator]]:bg-subtle-foreground";
  return "[&_[data-slot=progress-indicator]]:bg-info";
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
    return <Spinner className="size-3.5 text-muted-foreground" />;
  }
  const fillFraction = model.ratio ?? 0.25;
  const dashOffset = RING_CIRCUMFERENCE * (1 - fillFraction);

  return (
    <svg
      viewBox="0 0 14 14"
      aria-hidden="true"
      className="size-3.5 -rotate-90"
      data-testid="context-usage-ring-svg"
    >
      <circle
        cx="7"
        cy="7"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="1.5"
        className="stroke-current text-border"
      />
      <circle
        cx="7"
        cy="7"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray={
          model.tone === "pending" ? "2.2 2.2" : String(RING_CIRCUMFERENCE)
        }
        strokeDashoffset={model.tone === "pending" ? 0 : dashOffset}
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
  onOpenFullStats?: () => void;
}

// Renders the 320px hover preview card interior showing token usage, pending notice, stats, and compaction CTA.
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
  onOpenFullStats,
}: ContextUsagePopoverBodyProps) {
  const { t } = useTranslation();
  const usedLabel = usage ? formatCompactTokenCount(usage.usedTokens) : null;
  const maxLabel =
    usage && usage.maxTokens !== null
      ? formatCompactTokenCount(usage.maxTokens)
      : null;
  const canCompactHistory = hasCompletedTurns || activeTurnRunning;
  const canTriggerCompact =
    compactSupported &&
    !disabled &&
    !busy &&
    canCompactHistory &&
    compactionState === "idle";

  return (
    <div
      data-testid="context-usage-popover"
      className="flex w-80 flex-col gap-2.5 p-3"
    >
      {usage !== null && model !== null && usedLabel !== null && (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">
              {t("composer.contextUsageTitle")}
            </span>
            {pending && (
              <StatusBadge
                tone="neutral"
                data-testid="context-usage-pending-badge"
                className="font-normal"
              >
                {t("composer.contextUsagePendingBadge")}
              </StatusBadge>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span
              data-testid="context-usage-summary"
              className="font-mono text-xs text-muted-foreground tabular-nums"
            >
              {maxLabel !== null && model.percent !== null
                ? t("composer.contextUsageTokensRatio", {
                    used: usedLabel,
                    max: maxLabel,
                    percent: model.percent,
                  })
                : t("composer.contextUsageTokensOnly", { used: usedLabel })}
            </span>
            {model.ratio !== null && (
              <Progress
                value={Math.round(model.ratio * 100)}
                aria-label={t("composer.contextUsageTitle")}
                className={cn(
                  "w-full gap-0 [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:bg-surface [&_[data-slot=progress-indicator]]:transition-[width]",
                  barToneIndicatorClass(model.tone),
                )}
              />
            )}
            {pending && (
              <p className="text-xs leading-snug text-subtle-foreground">
                {t("composer.contextUsagePendingHint")}
              </p>
            )}
          </div>
        </>
      )}

      {compactSupported && (
        <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5">
          {compactionState === "idle" ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="context-popover-compact-button"
                disabled={!canTriggerCompact}
                onClick={onCompact}
                className="w-full justify-center gap-1.5"
              >
                {busy ? <Spinner /> : <Minimize2 />}
                <span>
                  {activeTurnRunning
                    ? t("composer.contextCompactQueueAction")
                    : t("composer.contextCompactAction")}
                </span>
              </Button>
              {!canCompactHistory && (
                <p className="text-xs leading-snug text-subtle-foreground">
                  {t("composer.contextCompactEmptyHint")}
                </p>
              )}
            </>
          ) : (
            <div className="flex flex-col gap-1.5">
              <p className="text-xs leading-snug text-muted-foreground">
                {compactionState === "queued"
                  ? t("composer.contextCompactQueuedHint")
                  : t("composer.contextCompactRunningHint")}
              </p>
              {onCancelCompaction && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="context-popover-cancel-button"
                  disabled={disabled || busy}
                  onClick={onCancelCompaction}
                  className="w-full justify-center gap-1.5"
                >
                  {busy ? <Spinner /> : <X />}
                  <span>{t("composer.contextCompactCancelAction")}</span>
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {(threadUsage !== undefined || onOpenFullStats !== undefined) && (
        <ThreadUsagePopoverSection
          summary={threadUsage ?? null}
          loading={threadUsageLoading}
          onOpenFullStats={onOpenFullStats}
        />
      )}
    </div>
  );
}
