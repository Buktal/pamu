/**
 * Pure presentational body for Settings -> Data & Stats -> Usage Stats -> Runtime Status tab.
 * Lists configured Provider instances' readiness, latest observed model, and latest failure
 * (rate-limit reset countdown or network/auth Pamu Error ID) with direct Re-probe and Marketplace actions.
 */
import type {
  ProviderRuntimeStatusItem,
  QuotaWindowSlot,
  RuntimeInstanceFailureSummary,
  RuntimeStatusSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import { Check, Copy, RefreshCw, Store } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Progress } from "@/components/ui/progress";
import { formatCountdownMs, resolveRemainingRateLimitMs } from "@/lib/format";
import { useCopyFeedback } from "@/lib/useCopyFeedback";

export interface RuntimeStatusBodyProps {
  snapshot: RuntimeStatusSnapshot;
  probingInstanceIds: ReadonlySet<string>;
  onReprobe: (instanceId: string) => void;
  onOpenMarketplace: (instanceId: string) => void;
  nowMs?: number;
}

// Resolves honest semantic badge tone and label distinguishing disabled, failing, unprobed, unavailable, and ready.
function resolveInstanceStatusBadge(
  item: ProviderRuntimeStatusItem,
  t: (key: string) => string,
): { tone: string; label: string } {
  if (!item.enabled) {
    return {
      tone: "bg-surface text-subtle-foreground",
      label: t("usage.runtimeDisabled"),
    };
  }
  if (item.lastFailure?.category === "rate_limit") {
    return {
      tone: "bg-warning-surface text-warning-surface-foreground",
      label: t("usage.runtimeStatusRateLimited"),
    };
  }
  if (item.lastFailure) {
    return {
      tone: "bg-destructive-surface text-destructive-surface-foreground",
      label: t("usage.runtimeStatusError"),
    };
  }
  if (item.lastProbeAtMs === null) {
    return {
      tone: "bg-surface text-subtle-foreground",
      label: t("usage.runtimeStatusNotProbed"),
    };
  }
  if (!item.available) {
    return {
      tone: "bg-destructive-surface text-destructive-surface-foreground",
      label: t("usage.runtimeUnavailable"),
    };
  }
  return {
    tone: "bg-success-surface text-success-surface-foreground",
    label: t("usage.runtimeHealthy"),
  };
}

// Renders the latest failure strip for an instance with rate-limit countdown and copyable Pamu Error ID.
function InstanceFailureAlert({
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
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg px-3 py-2.5 text-sm",
        failure.category === "rate_limit"
          ? "bg-warning-surface text-warning-surface-foreground"
          : "bg-destructive-surface text-destructive-surface-foreground",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{failure.summary}</span>
        {remainingMs !== null && remainingMs > 0 && (
          <span className="font-mono text-xs tabular-nums">
            {t("usage.runtimeResetIn", {
              countdown: formatCountdownMs(remainingMs),
            })}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-mono">
          {t("usage.runtimeErrorIdLabel")}: {failure.errorId}
        </span>
        <Pressable
          type="button"
          onClick={() => void copyText(failure.errorId)}
          className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
        >
          {copiedErrorId ? (
            <Check className="size-3" />
          ) : (
            <Copy className="size-3" />
          )}
          {copiedErrorId
            ? t("usage.runtimeCopied")
            : t("usage.runtimeCopyErrorId")}
        </Pressable>
      </div>
    </div>
  );
}

// Renders passive in-band or manually refreshed subscription quota windows for one instance.
function InstanceQuotaWindows({
  windows,
  nowMs,
}: {
  windows: readonly QuotaWindowSlot[];
  nowMs: number;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="runtime-quota-windows"
      className="flex flex-col gap-2 rounded-lg bg-surface px-3 py-2.5"
    >
      <span className="text-xs font-medium text-muted-foreground">
        {t("usage.runtimeQuotaHeading")}
      </span>
      <div className="grid gap-2 sm:grid-cols-2">
        {windows.map((slot) => {
          const clamped =
            slot.usedPercent !== null
              ? Math.min(100, Math.max(0, Math.round(slot.usedPercent)))
              : null;
          const remainingMs =
            slot.resetAtMs !== null
              ? Math.max(0, slot.resetAtMs - nowMs)
              : null;
          const barToneIndicatorClass =
            clamped !== null && clamped >= 90
              ? "[&_[data-slot=progress-indicator]]:bg-destructive"
              : clamped !== null && clamped >= 75
                ? "[&_[data-slot=progress-indicator]]:bg-warning"
                : "[&_[data-slot=progress-indicator]]:bg-primary";
          return (
            <div
              key={slot.windowId}
              data-testid={`runtime-quota-window-${slot.windowId}`}
              className="flex flex-col gap-1"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  {slot.label}
                </span>
                <div className="flex items-center gap-2 font-mono tabular-nums text-muted-foreground">
                  {clamped !== null && (
                    <span>
                      {t("usage.runtimeQuotaUsed", { percent: clamped })}
                    </span>
                  )}
                  {remainingMs !== null && remainingMs > 0 && (
                    <span>
                      {t("usage.runtimeResetIn", {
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
                    "w-full gap-0 [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:bg-border-subtle",
                    barToneIndicatorClass,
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

// Renders one Provider instance readiness & failure status card.
function InstanceStatusCard({
  item,
  probing,
  onReprobe,
  onOpenMarketplace,
  nowMs,
}: {
  item: ProviderRuntimeStatusItem;
  probing: boolean;
  onReprobe: (instanceId: string) => void;
  onOpenMarketplace: (instanceId: string) => void;
  nowMs: number;
}) {
  const { t } = useTranslation();
  const badge = resolveInstanceStatusBadge(item, (k) => t(k as never));

  return (
    <div
      data-testid={`runtime-status-card-${item.instanceId}`}
      className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-medium text-foreground">
              {item.displayName}
            </span>
            <span className="font-mono text-xs text-subtle-foreground">
              {item.provider}
            </span>
            <span
              data-testid={`runtime-status-badge-${item.instanceId}`}
              className={cn(
                "rounded-full px-2 py-0.5 text-xs font-medium",
                badge.tone,
              )}
            >
              {badge.label}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            {item.latestModelId && (
              <span className="font-mono">
                {t("usage.runtimeLatestModel", { model: item.latestModelId })}
              </span>
            )}
            <span>
              {item.lastProbeAtMs
                ? t("usage.runtimeLastProbe", {
                    time: new Date(item.lastProbeAtMs).toLocaleTimeString(),
                  })
                : t("usage.runtimeNotProbed")}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={probing || !item.enabled}
            onClick={() => onReprobe(item.instanceId)}
          >
            <RefreshCw
              data-icon="inline-start"
              className={cn(probing && "animate-spin")}
            />
            {probing ? t("usage.runtimeReprobing") : t("usage.runtimeReprobe")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenMarketplace(item.instanceId)}
          >
            <Store data-icon="inline-start" />
            {t("usage.runtimeOpenMarketplace")}
          </Button>
        </div>
      </div>

      {item.statusMessage && !item.available && (
        <p className="rounded-lg bg-surface px-3 py-2 text-sm text-muted-foreground">
          {item.statusMessage}
        </p>
      )}

      {item.quotaWindows.length > 0 && (
        <InstanceQuotaWindows windows={item.quotaWindows} nowMs={nowMs} />
      )}

      {item.lastFailure && (
        <InstanceFailureAlert failure={item.lastFailure} nowMs={nowMs} />
      )}
    </div>
  );
}

// Renders the Runtime Status view listing all configured instances and their latest diagnostic status.
export function RuntimeStatusBody({
  snapshot,
  probingInstanceIds,
  onReprobe,
  onOpenMarketplace,
  nowMs,
}: RuntimeStatusBodyProps) {
  const { t } = useTranslation();
  const [liveNowMs, setLiveNowMs] = useState(() => nowMs ?? Date.now());

  // Keeps rate-limit and quota reset countdowns live while Runtime Status is mounted.
  useEffect(() => {
    if (nowMs !== undefined) return;
    setLiveNowMs(Date.now());
    const timer = setInterval(() => setLiveNowMs(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [nowMs]);

  const effectiveNowMs = nowMs ?? liveNowMs;

  return (
    <div className="flex flex-col gap-4" data-testid="runtime-status-body">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-medium text-foreground">
          {t("usage.runtimeTitle")}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t("usage.runtimeDescription")}
        </p>
      </div>

      {snapshot.instances.length === 0 ? (
        <div className="rounded-xl border border-border-subtle bg-panel p-6 text-center text-sm text-muted-foreground">
          {t("usage.runtimeEmpty")}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {snapshot.instances.map((item) => (
            <InstanceStatusCard
              key={item.instanceId}
              item={item}
              probing={probingInstanceIds.has(item.instanceId)}
              onReprobe={onReprobe}
              onOpenMarketplace={onOpenMarketplace}
              nowMs={effectiveNowMs}
            />
          ))}
        </div>
      )}
    </div>
  );
}
