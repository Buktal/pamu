/**
 * Conditional passive quota-window bars and recent turn-failure alerts rendered inside an agent
 * instance's "Status & connection" card. Renders nothing when healthy with no quota data.
 */
import type {
  ProviderRuntimeStatusItem,
  QuotaWindowSlot,
  RuntimeInstanceFailureSummary,
} from "@pamu/contracts";
import { cn } from "cn";
import { clamp } from "es-toolkit";
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Progress } from "@/components/ui/progress";
import { useCopyFeedback } from "@/lib/clipboard";
import { formatCountdownMs, resolveRemainingRateLimitMs } from "@/lib/format";

export interface ProviderQuotaAndFailureRowsProps {
  runtimeItem: ProviderRuntimeStatusItem | null;
  nowMs?: number;
}

// Returns true when any quota slot or rate-limit failure carries an active reset countdown.
function hasResetCountdown(item: ProviderRuntimeStatusItem): boolean {
  if (item.quotaWindows.some((slot) => slot.resetAtMs !== null)) return true;
  return (
    item.lastFailure?.category === "rate_limit" &&
    (item.lastFailure.resetAtMs !== null ||
      item.lastFailure.retryAfterMs !== null)
  );
}

// Renders passive in-band quota progress bars for one configured agent instance.
function QuotaWindowsRow({
  windows,
  nowMs,
}: {
  windows: readonly QuotaWindowSlot[];
  nowMs: number;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="provider-quota-windows"
      className="flex flex-col gap-3 px-4 py-3"
    >
      <div className="text-base font-medium text-foreground">
        {t("provider.quotaRowLabel")}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {windows.map((slot) => {
          const clamped =
            slot.usedPercent !== null
              ? clamp(Math.round(slot.usedPercent), 0, 100)
              : null;
          const remainingMs =
            slot.resetAtMs !== null
              ? Math.max(0, slot.resetAtMs - nowMs)
              : null;
          const indicatorClass =
            clamped !== null && clamped >= 90
              ? "[&_[data-slot=progress-indicator]]:bg-destructive"
              : clamped !== null && clamped >= 75
                ? "[&_[data-slot=progress-indicator]]:bg-warning"
                : "[&_[data-slot=progress-indicator]]:bg-primary";
          return (
            <div
              key={slot.windowId}
              data-testid={`provider-quota-window-${slot.windowId}`}
              className="flex flex-col gap-1.5"
            >
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="font-medium text-foreground">
                  {slot.label}
                </span>
                <div className="flex items-center gap-2 font-mono tabular-nums text-subtle-foreground">
                  {clamped !== null && (
                    <span>{t("provider.quotaUsed", { percent: clamped })}</span>
                  )}
                  {remainingMs !== null && remainingMs > 0 && (
                    <span>
                      {t("provider.quotaResetIn", {
                        countdown: formatCountdownMs(remainingMs),
                      })}
                    </span>
                  )}
                </div>
              </div>
              {clamped !== null && (
                <Progress
                  value={clamped}
                  aria-label={slot.label}
                  className={cn(
                    "w-full gap-0 [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:rounded-full [&_[data-slot=progress-track]]:bg-surface [&_[data-slot=progress-indicator]]:rounded-full",
                    indicatorClass,
                  )}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Renders the latest failure banner with rate-limit reset countdown and copyable Pamu Error ID.
function RuntimeFailureAlertRow({
  failure,
  nowMs,
}: {
  failure: RuntimeInstanceFailureSummary;
  nowMs: number;
}) {
  const { t } = useTranslation();
  const [copiedErrorId, copyText] = useCopyFeedback();

  const remainingMs =
    failure.category === "rate_limit"
      ? resolveRemainingRateLimitMs(
          failure.resetAtMs,
          failure.retryAfterMs,
          nowMs,
          failure.occurredAtMs,
        )
      : null;

  return (
    <div className="px-4 py-3" data-testid="provider-runtime-failure-alert">
      <StatusAlert
        tone={failure.category === "rate_limit" ? "warning" : "destructive"}
        density="compact"
        title={failure.summary}
        description={
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {remainingMs !== null && remainingMs > 0 && (
              <span className="font-mono tabular-nums">
                {t("provider.quotaResetIn", {
                  countdown: formatCountdownMs(remainingMs),
                })}
              </span>
            )}
            <span className="font-mono">
              {t("provider.failureErrorIdLabel")}: {failure.errorId}
            </span>
            <Pressable
              type="button"
              onClick={() => void copyText(failure.errorId)}
              className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
            >
              {copiedErrorId ? (
                <Check className="size-3.5" />
              ) : (
                <Copy className="size-3.5" />
              )}
              {copiedErrorId
                ? t("provider.copied")
                : t("provider.failureCopyErrorId")}
            </Pressable>
          </div>
        }
      />
    </div>
  );
}

// Renders quota windows and recent turn failure alert only when non-empty/failing.
export function ProviderQuotaAndFailureRows({
  runtimeItem,
  nowMs,
}: ProviderQuotaAndFailureRowsProps) {
  const [liveNowMs, setLiveNowMs] = useState(() => nowMs ?? Date.now());
  const needsTimer =
    nowMs === undefined &&
    runtimeItem !== null &&
    hasResetCountdown(runtimeItem);

  useEffect(() => {
    if (!needsTimer) return;
    setLiveNowMs(Date.now());
    const timer = setInterval(() => setLiveNowMs(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [needsTimer]);

  if (
    !runtimeItem ||
    (runtimeItem.quotaWindows.length === 0 && !runtimeItem.lastFailure)
  ) {
    return null;
  }

  const effectiveNowMs = nowMs ?? liveNowMs;

  return (
    <>
      {runtimeItem.quotaWindows.length > 0 && (
        <QuotaWindowsRow
          windows={runtimeItem.quotaWindows}
          nowMs={effectiveNowMs}
        />
      )}
      {runtimeItem.lastFailure && (
        <RuntimeFailureAlertRow
          failure={runtimeItem.lastFailure}
          nowMs={effectiveNowMs}
        />
      )}
    </>
  );
}
