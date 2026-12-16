/**
 * Composer footer context-usage ring popover and compact icon button positioned to the left of the
 * model picker. Displays reported `used / max` token progress, post-compaction `pending` state, and
 * one-click compaction trigger; falls back to a minimal compact button when usage is unreported, or
 * hides completely when the Provider neither reports usage nor supports compaction.
 */

import type { ContextUsage, ThreadUsageSummary } from "@pamu/contracts";
import { cn } from "cn";
import { BarChart3, Minimize2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getThreadUsageSummary } from "@/agent/usage";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { ThreadUsagePopoverSection } from "./ThreadUsagePopoverSection";

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Confirmed context occupancy threshold (~85%) that triggers the gentle inline compaction reminder. */
export const CONTEXT_COMPACTION_REMINDER_THRESHOLD = 0.85;

export type ComposerCompactionState = "idle" | "queued" | "running";

export interface ContextCompactionReminderParams {
  usage: ContextUsage | null;
  pending: boolean;
  compactSupported: boolean;
  hasCompletedTurns: boolean;
  activeTurnRunning: boolean;
  compactionState: ComposerCompactionState;
  composerEditable: boolean;
  workspaceMissing?: boolean;
  hasPendingRecovery?: boolean;
  isConfirmingRecovery?: boolean;
  hasPendingProviderSwitch: boolean;
  hasPendingInteraction: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  dismissed: boolean;
}

export interface ContextCompactionReminderModel {
  percent: number;
  usedLabel: string;
  maxLabel: string;
}

export interface ContextCompactionReminderBannerProps {
  reminder: ContextCompactionReminderModel;
  busy?: boolean;
  onCompact: () => void;
  onDismiss: () => void;
}

export interface ContextUsageRingModel {
  ratio: number | null;
  percent: number | null;
  tone: "normal" | "warning" | "critical" | "pending";
}

export interface ContextUsageButtonProps {
  threadId?: string;
  usage: ContextUsage | null;
  pending: boolean;
  compactSupported: boolean;
  hasCompletedTurns: boolean;
  activeTurnRunning: boolean;
  compactionState: ComposerCompactionState;
  disabled?: boolean;
  busy?: boolean;
  onCompact: () => void;
  onCancelCompaction?: () => void;
  onOpenFullStats?: () => void;
}

// Formats token counts concisely using K/M suffixes while keeping sub-thousand values exact.
export function formatCompactTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`;
  }
  return String(safe);
}

// Computes clamped usage ratio, rounded percentage, and semantic tone for the context progress ring.
export function deriveContextUsageRingModel(
  usage: ContextUsage | null,
  pending: boolean,
): ContextUsageRingModel {
  if (!usage) {
    return { ratio: null, percent: null, tone: pending ? "pending" : "normal" };
  }
  const hasMax = usage.maxTokens !== null && usage.maxTokens > 0;
  const ratio = hasMax
    ? Math.min(1, Math.max(0, usage.usedTokens / (usage.maxTokens as number)))
    : null;
  const percent = ratio !== null ? Math.round(ratio * 100) : null;
  if (pending) {
    return { ratio, percent, tone: "pending" };
  }
  if (ratio !== null && ratio >= CONTEXT_COMPACTION_REMINDER_THRESHOLD) {
    return { ratio, percent, tone: "critical" };
  }
  if (ratio !== null && ratio >= 0.7) {
    return { ratio, percent, tone: "warning" };
  }
  return { ratio, percent, tone: "normal" };
}

// Evaluates whether a gentle non-blocking ~85% context compaction reminder should be displayed.
export function deriveContextCompactionReminder(
  params: ContextCompactionReminderParams,
): ContextCompactionReminderModel | null {
  if (
    params.dismissed ||
    params.pending ||
    !params.usage ||
    params.usage.maxTokens === null ||
    params.usage.maxTokens <= 0 ||
    !params.compactSupported ||
    !params.hasCompletedTurns ||
    params.activeTurnRunning ||
    params.compactionState !== "idle" ||
    !params.composerEditable ||
    params.workspaceMissing ||
    params.hasPendingRecovery ||
    params.isConfirmingRecovery ||
    params.hasPendingProviderSwitch ||
    params.hasPendingInteraction ||
    params.exitSettling ||
    params.isSubmitting
  ) {
    return null;
  }
  const ratio = params.usage.usedTokens / params.usage.maxTokens;
  if (ratio < CONTEXT_COMPACTION_REMINDER_THRESHOLD) {
    return null;
  }
  return {
    percent: Math.min(100, Math.round(ratio * 100)),
    usedLabel: formatCompactTokenCount(params.usage.usedTokens),
    maxLabel: formatCompactTokenCount(params.usage.maxTokens),
  };
}

// Non-blocking inline strip rendered above the composer when confirmed context usage reaches ~85%.
export function ContextCompactionReminderBanner({
  reminder,
  busy = false,
  onCompact,
  onDismiss,
}: ContextCompactionReminderBannerProps) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      data-testid="context-compaction-reminder"
      className="mx-auto mb-2 flex w-full max-w-3xl flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning bg-warning-surface px-3.5 py-2 text-xs text-warning-surface-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Minimize2 className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0 leading-snug">
          {t("composer.contextCompactReminderMessage", {
            percent: reminder.percent,
            used: reminder.usedLabel,
            max: reminder.maxLabel,
          })}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          data-testid="context-compaction-reminder-action"
          onClick={onCompact}
          className="gap-1.5 rounded-lg border-warning bg-card text-foreground"
        >
          {busy ? <Spinner /> : <Minimize2 />}
          <span>{t("composer.contextCompactReminderAction")}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="context-compaction-reminder-dismiss"
          aria-label={t("errors.dismiss")}
          onClick={onDismiss}
          className="rounded-lg text-warning-surface-foreground hover:bg-surface-hover"
        >
          <X className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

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

// Renders the 16px circular SVG progress ring representing reported context window occupancy.
function ContextUsageRingIcon({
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
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="size-4 -rotate-90"
      data-testid="context-usage-ring-svg"
    >
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="1.75"
        className="stroke-current text-border"
      />
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeDasharray={
          model.tone === "pending" ? "2.5 2.5" : String(RING_CIRCUMFERENCE)
        }
        strokeDashoffset={model.tone === "pending" ? 0 : dashOffset}
        className={cn(
          "stroke-current transition-[stroke-dashoffset]",
          ringToneClass(model.tone),
        )}
      />
    </svg>
  );
}

// Renders the interactive popover interior showing token usage, pending notice, and compaction CTA.
export function ContextUsagePopoverBody({
  usage,
  pending,
  model,
  compactSupported,
  hasCompletedTurns,
  activeTurnRunning,
  compactionState,
  disabled,
  busy,
  onCompact,
  onCancelCompaction,
  threadUsage,
  threadUsageLoading = false,
  onOpenFullStats,
}: Omit<ContextUsageButtonProps, "usage" | "threadId"> & {
  usage: ContextUsage | null;
  model: ContextUsageRingModel | null;
  threadUsage?: ThreadUsageSummary | null;
  threadUsageLoading?: boolean;
}) {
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
      className="flex w-64 flex-col gap-2.5 p-3"
    >
      {usage !== null && model !== null && usedLabel !== null && (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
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

// Resolves cached cumulative thread usage only when its tagged threadId matches the active thread.
export function resolveScopedThreadUsageSummary(
  state: { threadId: string; summary: ThreadUsageSummary | null } | null,
  threadId: string | undefined,
): ThreadUsageSummary | null {
  return threadId && state?.threadId === threadId ? state.summary : null;
}

// Renders either the context-usage ring popover, a bare compact icon button, or nothing when unsupported.
export function ContextUsageButton({
  threadId,
  usage,
  pending,
  compactSupported,
  hasCompletedTurns,
  activeTurnRunning,
  compactionState,
  disabled = false,
  busy = false,
  onCompact,
  onCancelCompaction,
  onOpenFullStats,
}: ContextUsageButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [threadUsageState, setThreadUsageState] = useState<{
    threadId: string;
    summary: ThreadUsageSummary | null;
  } | null>(null);
  const [threadUsageLoading, setThreadUsageLoading] = useState(false);

  // Lazily loads cumulative thread usage strictly when the popover opens and tags results by threadId.
  useEffect(() => {
    if (!open || !threadId) return;
    let cancelled = false;
    const requestedThreadId = threadId;
    setThreadUsageLoading(true);
    void getThreadUsageSummary(requestedThreadId)
      .then((summary) => {
        if (!cancelled) {
          setThreadUsageState({ threadId: requestedThreadId, summary });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setThreadUsageState({ threadId: requestedThreadId, summary: null });
        }
      })
      .finally(() => {
        if (!cancelled) setThreadUsageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, threadId]);

  const canShowStatsPopover = Boolean(
    threadId && (hasCompletedTurns || onOpenFullStats),
  );
  if (!compactSupported && usage === null && !canShowStatsPopover) {
    return null;
  }

  if (usage === null && !canShowStatsPopover) {
    const canCompactHistory = hasCompletedTurns || activeTurnRunning;
    const compactDisabled =
      disabled || busy || !canCompactHistory || compactionState !== "idle";
    const buttonLabel =
      compactionState === "running"
        ? t("composer.contextCompactRunningAction")
        : compactionState === "queued"
          ? t("composer.contextCompactQueuedAction")
          : !canCompactHistory
            ? t("composer.contextCompactEmptyHint")
            : activeTurnRunning
              ? t("composer.contextCompactQueueAction")
              : t("composer.contextCompactButtonLabel");

    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="composer-compact-button"
        aria-label={buttonLabel}
        title={buttonLabel}
        disabled={compactDisabled}
        onClick={onCompact}
        className="size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        {compactionState === "running" || busy ? (
          <Spinner className="size-3.5" />
        ) : (
          <Minimize2 className="size-3.5" />
        )}
      </Button>
    );
  }

  const scopedThreadUsage = resolveScopedThreadUsageSummary(
    threadUsageState,
    threadId,
  );
  const ringModel = usage ? deriveContextUsageRingModel(usage, pending) : null;
  const triggerLabel =
    ringModel !== null
      ? ringModel.percent !== null
        ? `${t("composer.contextUsageLabel")} (${ringModel.percent}%)`
        : t("composer.contextUsageLabel")
      : t("usage.popoverThreadUsageTitle");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            data-testid="context-usage-trigger"
            data-context-pending={pending ? "true" : undefined}
            aria-label={triggerLabel}
            title={triggerLabel}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        {ringModel ? (
          <ContextUsageRingIcon
            model={ringModel}
            running={compactionState === "running"}
          />
        ) : compactionState === "running" || busy ? (
          <Spinner className="size-3.5" />
        ) : (
          <BarChart3 className="size-3.5" />
        )}
      </PopoverTrigger>
      <AppPopoverContent align="end" side="top" sideOffset={8} className="p-0">
        <ContextUsagePopoverBody
          usage={usage}
          pending={pending}
          model={ringModel}
          compactSupported={compactSupported}
          hasCompletedTurns={hasCompletedTurns}
          activeTurnRunning={activeTurnRunning}
          compactionState={compactionState}
          disabled={disabled}
          busy={busy}
          onCompact={() => {
            setOpen(false);
            onCompact();
          }}
          onCancelCompaction={
            onCancelCompaction
              ? () => {
                  setOpen(false);
                  onCancelCompaction();
                }
              : undefined
          }
          threadUsage={threadId ? scopedThreadUsage : undefined}
          threadUsageLoading={threadUsageLoading && scopedThreadUsage === null}
          onOpenFullStats={
            onOpenFullStats
              ? () => {
                  setOpen(false);
                  onOpenFullStats();
                }
              : undefined
          }
        />
      </AppPopoverContent>
    </Popover>
  );
}
