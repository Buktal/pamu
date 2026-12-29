/**
 * Composer footer context-usage ring hover preview card and compact icon button positioned to the
 * left of the model picker. Displays a 14px SVG progress ring with 0ms hover / touch-open detail card
 * showing reported `used / max` occupancy, token buckets, cache hit rate, honest cost confidence,
 * and compaction CTA.
 */

import type { ContextUsage, ThreadUsageSummary } from "@pamu/contracts";
import { clamp } from "es-toolkit";
import { BarChart3, Minimize2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getThreadUsageSummary } from "@/agent/usage";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useProviderRuntimeQuota } from "@/state";
import {
  ContextUsagePopoverBody,
  ContextUsageRingIcon,
} from "./ContextUsageCardBody";
import {
  type ComposerCompactionState,
  type ContextUsageRingModel,
  formatCompactTokenCount,
} from "./contextUsageModel";

export {
  type ComposerCompactionState,
  ContextUsagePopoverBody,
  ContextUsageRingIcon,
  type ContextUsageRingModel,
  formatCompactTokenCount,
};

/** Confirmed context occupancy threshold (~85%) that triggers the gentle inline compaction reminder. */
export const CONTEXT_COMPACTION_REMINDER_THRESHOLD = 0.85;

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

export interface ContextUsageButtonProps {
  threadId?: string;
  instanceId?: string | null;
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
    ? clamp(usage.usedTokens / (usage.maxTokens as number), 0, 1)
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
    <StatusAlert
      tone="warning"
      role="status"
      density="compact"
      data-testid="context-compaction-reminder"
      icon={<Minimize2 />}
      description={t("composer.contextCompactReminderMessage", {
        percent: reminder.percent,
        used: reminder.usedLabel,
        max: reminder.maxLabel,
      })}
      action={
        <>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            data-testid="context-compaction-reminder-action"
            onClick={onCompact}
            className="gap-1.5 rounded-lg"
          >
            {busy ? <AppSpinner /> : <Minimize2 />}
            <span>{t("composer.contextCompactReminderAction")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="context-compaction-reminder-dismiss"
            aria-label={t("errors.dismiss")}
            onClick={onDismiss}
            className="rounded-lg text-warning-surface-foreground hover:bg-surface-hover"
          >
            <X className="size-3.5" />
          </Button>
        </>
      }
      className="mx-auto mb-2 w-full max-w-4xl items-center rounded-xl px-3.5 py-2"
    />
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
  instanceId,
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

  const runtimeStatus = useProviderRuntimeQuota(instanceId);
  const quotaWindows = runtimeStatus?.quotaWindows;

  const canShowStatsPopover = Boolean(
    threadId &&
      (hasCompletedTurns ||
        onOpenFullStats ||
        (quotaWindows && quotaWindows.length > 0)),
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
        disabled={compactDisabled}
        onClick={onCompact}
        className="size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        {compactionState === "running" || busy ? (
          <AppSpinner className="size-3.5" />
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
        openOnHover
        delay={120}
        closeDelay={120}
        render={
          <Pressable
            type="button"
            data-testid="context-usage-trigger"
            data-context-pending={pending ? "true" : undefined}
            aria-label={triggerLabel}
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
          <AppSpinner className="size-3.5" />
        ) : (
          <BarChart3 className="size-3.5" />
        )}
      </PopoverTrigger>
      <AppPopoverContent
        align="end"
        side="top"
        sideOffset={4}
        className="w-80 rounded-xl bg-menu p-0 shadow-md"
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
          quotaWindows={quotaWindows}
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
