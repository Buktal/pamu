/**
 * Lightweight, dismissible in-thread recovery banner rendered above the Composer strictly when
 * the latest turn on the active thread failed due to `rate_limit`, `network`, or `auth`.
 * Never triggers unattended auto-retry; provides explicit Retry, Switch Provider, Re-probe,
 * and Agent Marketplace recovery paths.
 */
import type { FailureCategory, FailureDetail, Turn } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  RefreshCw,
  RotateCcw,
  Store,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { probeProviderInstance } from "@/agent/client";
import { Button, Pressable } from "@/components/Button";
import {
  formatCountdownMs,
  resolveRemainingRateLimitMs,
} from "@/lib/usageFormat";

const RECOVERABLE_FAILURE_CATEGORIES = new Set<FailureCategory>([
  "rate_limit",
  "network",
  "auth",
]);

export interface TurnFailureRecoveryBannerProps {
  turn: Turn;
  failure: FailureDetail;
  instanceId: string;
  canSwitchProvider: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onSwitchProvider?: () => void;
  onOpenMarketplace: () => void;
  onDismiss: () => void;
  nowMs?: number;
}

// Returns the latest turn if and only if it failed with a recoverable category (`rate_limit`/`network`/`auth`) and is not dismissed.
export function findLatestRecoverableTurnFailure(
  latestTurn: Turn | null | undefined,
  dismissedTurnIds: ReadonlySet<string>,
): { turn: Turn; failure: FailureDetail } | null {
  if (latestTurn?.status !== "failed" || !latestTurn.failure) {
    return null;
  }
  if (!RECOVERABLE_FAILURE_CATEGORIES.has(latestTurn.failure.category)) {
    return null;
  }
  if (dismissedTurnIds.has(latestTurn.id)) {
    return null;
  }
  return { turn: latestTurn, failure: latestTurn.failure };
}

// Renders the rate-limit, network, or auth in-thread recovery banner directly above the composer.
export function TurnFailureRecoveryBanner({
  turn,
  failure,
  instanceId,
  canSwitchProvider,
  retryDisabled,
  onRetry,
  onSwitchProvider,
  onOpenMarketplace,
  onDismiss,
  nowMs,
}: TurnFailureRecoveryBannerProps) {
  const { t } = useTranslation();
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  const [probing, setProbing] = useState(false);
  const [probeFeedback, setProbeFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const isRateLimit = failure.category === "rate_limit";
  const hasResetWindow =
    isRateLimit &&
    (typeof failure.resetAtMs === "number" ||
      typeof failure.retryAfterMs === "number");

  // Display-only 1s countdown ticker; never triggers unattended retry when countdown reaches zero.
  useEffect(() => {
    if (nowMs !== undefined || !hasResetWindow) return;
    const timer = setInterval(() => setLiveNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasResetWindow, nowMs]);

  const effectiveNow = nowMs ?? liveNowMs;
  const remainingMs = isRateLimit
    ? resolveRemainingRateLimitMs(
        failure.resetAtMs,
        failure.retryAfterMs,
        effectiveNow,
        turn.completedAt ?? turn.startedAt,
      )
    : null;

  const title = isRateLimit
    ? t("usage.recoveryRateLimitTitle")
    : failure.category === "auth"
      ? t("usage.recoveryAuthTitle")
      : t("usage.recoveryNetworkTitle");

  const subtitle = isRateLimit
    ? remainingMs !== null && remainingMs > 0
      ? t("usage.recoveryRateLimitResetAt", {
          countdown: formatCountdownMs(remainingMs),
        })
      : t("usage.recoveryRateLimitWaiting")
    : failure.summary;

  const handleReprobe = async () => {
    setProbing(true);
    setProbeFeedback(null);
    try {
      const status = await probeProviderInstance(instanceId);
      if (status.status === "available") {
        setProbeFeedback({ ok: true, message: t("usage.recoveryReprobeOk") });
      } else {
        setProbeFeedback({
          ok: false,
          message: t("usage.recoveryReprobeFailed", {
            reason: status.reason,
          }),
        });
      }
    } catch {
      setProbeFeedback({
        ok: false,
        message: t("usage.recoveryReprobeFailed", { reason: failure.summary }),
      });
    } finally {
      setProbing(false);
    }
  };

  return (
    <div
      data-testid="turn-failure-recovery-banner"
      data-failure-category={failure.category}
      className={cn(
        "mx-auto mb-2.5 flex w-full max-w-6xl flex-col gap-2 rounded-2xl border px-4 py-3",
        isRateLimit
          ? "border-warning bg-warning-surface text-warning-surface-foreground"
          : "border-destructive bg-destructive-surface text-destructive-surface-foreground",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {isRateLimit ? (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          ) : (
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-semibold">{title}</span>
            <span className="text-xs">{subtitle}</span>
            {!isRateLimit && (
              <span className="font-mono text-xs tabular-nums">
                {t("usage.runtimeErrorIdLabel")}: {failure.errorId}
              </span>
            )}
          </div>
        </div>
        <Pressable
          type="button"
          data-testid="recovery-banner-dismiss"
          aria-label={t("usage.recoveryDismiss")}
          onClick={onDismiss}
          className="shrink-0 rounded-sm p-0.5 opacity-80 transition-opacity hover:opacity-100"
        >
          <X className="size-3.5" />
        </Pressable>
      </div>

      {probeFeedback && (
        <p
          data-testid="recovery-banner-probe-feedback"
          className="m-0 rounded-lg bg-panel px-2.5 py-1.5 text-xs text-foreground"
        >
          {probeFeedback.message}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 pl-6">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          data-testid="recovery-banner-retry"
          disabled={retryDisabled}
          onClick={onRetry}
          className="gap-1.5"
        >
          <RotateCcw />
          <span>{t("usage.recoveryRetry")}</span>
        </Button>

        {isRateLimit && canSwitchProvider && onSwitchProvider && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="recovery-banner-switch-provider"
            onClick={onSwitchProvider}
            className="gap-1.5 border-warning bg-card text-foreground"
          >
            <ArrowLeftRight />
            <span>{t("usage.recoverySwitchProvider")}</span>
          </Button>
        )}

        {!isRateLimit && (
          <>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="recovery-banner-reprobe"
              disabled={probing}
              onClick={() => void handleReprobe()}
              className="gap-1.5 border-destructive bg-card text-foreground"
            >
              <RefreshCw className={cn(probing && "animate-spin")} />
              <span>{t("usage.recoveryReprobe")}</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="recovery-banner-open-marketplace"
              onClick={onOpenMarketplace}
              className="gap-1.5 border-destructive bg-card text-foreground"
            >
              <Store />
              <span>{t("usage.recoveryOpenMarketplace")}</span>
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
