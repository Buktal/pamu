/**
 * Composer footer context-usage ring hover preview card and compact icon button positioned to the
 * left of the model picker. Displays a 14px SVG progress ring with 0ms hover / touch-open detail card
 * showing reported `used / max` occupancy, token buckets, cache hit rate, honest cost confidence,
 * and compaction CTA.
 */

import type { ContextUsage, ThreadUsageSummary } from "@pamu/contracts";
import { BarChart3, Minimize2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getThreadUsageSummary } from "@/agent/usage";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import {
  ContextUsagePopoverBody,
  ContextUsageRingIcon,
} from "./context/ContextUsageCardBody";

export { ContextUsagePopoverBody, ContextUsageRingIcon };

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
      className="mx-auto mb-2 flex w-full max-w-6xl flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning bg-warning-surface px-3.5 py-2 text-xs text-warning-surface-foreground"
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

// Resolves cached cumulative thread usage only when its tagged threadId matches the active thread.
export function resolveScopedThreadUsageSummary(
  state: { threadId: string; summary: ThreadUsageSummary | null } | null,
  threadId: string | undefined,
): ThreadUsageSummary | null {
  return threadId && state?.threadId === threadId ? state.summary : null;
}

// Renders either the 14px context-usage ring hover card (`delay=0`, touch-accessible), a bare compact button, or nothing.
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
  const [pinnedByClick, setPinnedByClick] = useState(false);
  const touchHandledRef = useRef(false);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const [threadUsageState, setThreadUsageState] = useState<{
    threadId: string;
    summary: ThreadUsageSummary | null;
  } | null>(null);
  const [threadUsageLoading, setThreadUsageLoading] = useState(false);

  const clearHoverCloseTimer = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
    },
    [],
  );

  const scheduleHoverClose = () => {
    if (pinnedByClick) return;
    clearHoverCloseTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, 120);
  };

  // Lazily loads cumulative thread usage strictly when the hover preview card opens and tags results by threadId.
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
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        clearHoverCloseTimer();
        setOpen(nextOpen);
        if (!nextOpen) {
          setPinnedByClick(false);
        }
      }}
    >
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            data-testid="context-usage-trigger"
            data-context-pending={pending ? "true" : undefined}
            aria-label={triggerLabel}
            aria-expanded={open}
            title={triggerLabel}
            onMouseEnter={() => {
              clearHoverCloseTimer();
              setOpen(true);
            }}
            onMouseLeave={scheduleHoverClose}
            onPointerDown={(event) => {
              if (event.pointerType === "touch") {
                touchHandledRef.current = true;
                clearHoverCloseTimer();
                setOpen((prev) => {
                  const next = !prev;
                  setPinnedByClick(next);
                  return next;
                });
              }
            }}
            onClick={(event) => {
              if (touchHandledRef.current) {
                touchHandledRef.current = false;
                event.preventDefault();
                return;
              }
              clearHoverCloseTimer();
              if (open && !pinnedByClick) {
                // First desktop click after 0ms hover pins the popover open instead of dismissing it.
                event.preventDefault();
                setPinnedByClick(true);
                return;
              }
              const next = !open;
              setPinnedByClick(next);
              setOpen(next);
            }}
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
      <AppPopoverContent
        align="end"
        side="top"
        sideOffset={8}
        onMouseEnter={clearHoverCloseTimer}
        onMouseLeave={scheduleHoverClose}
        className="w-80 p-0 shadow-composer-soft"
      >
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
            setPinnedByClick(false);
            setOpen(false);
            onCompact();
          }}
          onCancelCompaction={
            onCancelCompaction
              ? () => {
                  setPinnedByClick(false);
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
                  setPinnedByClick(false);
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
