/**
 * Compact cached quota rows and restrained >= 90% non-blocking switch hints rendered inside
 * the Home and Thread Provider Instance switcher popovers strictly when cached data exists.
 */

import type { QuotaWindowSlot } from "@pamu/contracts";
import { cn } from "cn";
import { clamp } from "es-toolkit";
import { AlertTriangle, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { Progress } from "@/components/ui/progress";
import { formatCountdownMs } from "@/lib/format";
import {
  formatQuotaRemainingPercent,
  type HighQuotaUsageMatch,
  QUOTA_HIGH_USAGE_THRESHOLD_PERCENT,
  selectPrimarySwitcherQuotaWindows,
} from "./quotaSwitcherModel";

// Maps clamped used percentage to a semantic Progress bar indicator class from App.css tokens.
function quotaProgressIndicatorClass(usedPercent: number | null): string {
  if (usedPercent === null) {
    return "[&_[data-slot=progress-indicator]]:bg-subtle-foreground";
  }
  if (usedPercent >= QUOTA_HIGH_USAGE_THRESHOLD_PERCENT) {
    return "[&_[data-slot=progress-indicator]]:bg-destructive";
  }
  if (usedPercent >= 75) {
    return "[&_[data-slot=progress-indicator]]:bg-warning";
  }
  return "[&_[data-slot=progress-indicator]]:bg-primary";
}

// Renders compact remaining-% progress bars and reset countdowns strictly when cached quota exists.
export function InstanceQuotaSummary({
  windows,
  nowMs,
}: {
  windows: readonly QuotaWindowSlot[] | undefined;
  nowMs: number;
}) {
  const { t } = useTranslation();
  const visible = selectPrimarySwitcherQuotaWindows(windows);
  if (visible.length === 0) return null;

  return (
    <div
      data-testid="provider-switch-quota"
      className="mt-1 flex w-full flex-col gap-1 pl-6"
    >
      {visible.map((slot) => {
        const clampedUsed =
          slot.usedPercent !== null && Number.isFinite(slot.usedPercent)
            ? clamp(slot.usedPercent, 0, 100)
            : null;
        const remaining = formatQuotaRemainingPercent(clampedUsed);
        const remainingMs =
          slot.resetAtMs !== null && Number.isFinite(slot.resetAtMs)
            ? Math.max(0, slot.resetAtMs - nowMs)
            : null;
        const countdown =
          remainingMs !== null && remainingMs > 0
            ? formatCountdownMs(remainingMs)
            : null;
        const isCritical =
          clampedUsed !== null &&
          clampedUsed >= QUOTA_HIGH_USAGE_THRESHOLD_PERCENT;
        const resetTitle = countdown
          ? t("provider.quotaResetIn", { countdown })
          : undefined;

        return (
          <div
            key={slot.windowId}
            data-testid={`provider-switch-quota-${slot.windowId}`}
            title={resetTitle}
            className="flex min-w-0 items-center gap-1.5"
          >
            <span className="shrink-0 font-mono text-xs text-subtle-foreground">
              {slot.label}
            </span>
            {remaining !== null && (
              <Progress
                value={remaining}
                aria-label={slot.label}
                className={cn(
                  "min-w-8 flex-1 gap-0 [&_[data-slot=progress-track]]:h-1 [&_[data-slot=progress-track]]:rounded-full [&_[data-slot=progress-track]]:bg-surface [&_[data-slot=progress-indicator]]:rounded-full",
                  quotaProgressIndicatorClass(clampedUsed),
                )}
              />
            )}
            <span
              className={cn(
                "shrink-0 whitespace-nowrap font-mono text-xs tabular-nums",
                isCritical
                  ? "text-destructive-surface-foreground"
                  : "text-muted-foreground",
              )}
            >
              {remaining !== null
                ? t("providerSwitch.quotaRemainingCompact", {
                    percent: remaining,
                  })
                : null}
              {remaining !== null && countdown ? " · " : null}
              {countdown
                ? remaining !== null
                  ? countdown
                  : t("providerSwitch.quotaResetCompact", { countdown })
                : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// Renders a calm non-blocking warning strip when the active instance reaches >= 90% primary quota usage.
export function HighQuotaSwitchHint({
  highUsage,
  canSwitch,
  onSwitchClick,
  className,
}: {
  highUsage: HighQuotaUsageMatch | null;
  canSwitch: boolean;
  onSwitchClick?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!highUsage) return null;

  const message = canSwitch
    ? t("providerSwitch.highQuotaSwitchHint", {
        window: highUsage.window.label,
        percent: highUsage.usedPercent,
      })
    : t("providerSwitch.highQuotaSoloHint", {
        window: highUsage.window.label,
        percent: highUsage.usedPercent,
      });

  if (canSwitch && onSwitchClick) {
    return (
      <Pressable
        type="button"
        role="status"
        data-testid="model-picker-high-quota-hint"
        onClick={onSwitchClick}
        className={cn(
          "mx-1 mb-1 flex w-[calc(100%-0.5rem)] items-center gap-1.5 rounded-md border border-warning/30 bg-warning-surface px-2 py-1.5 text-left text-xs text-warning-surface-foreground transition-colors hover:bg-warning-surface/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 leading-snug">{message}</span>
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0" />
      </Pressable>
    );
  }

  return (
    <div
      role="status"
      data-testid="model-picker-high-quota-hint"
      className={cn(
        "mx-1 mb-1 flex items-center gap-1.5 rounded-md border border-warning/30 bg-warning-surface px-2 py-1.5 text-xs text-warning-surface-foreground",
        className,
      )}
    >
      <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 leading-snug">{message}</span>
    </div>
  );
}
