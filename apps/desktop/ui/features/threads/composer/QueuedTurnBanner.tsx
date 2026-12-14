/**
 * Docked status banner rendered directly above ThreadComposerArea when the active turn is queued
 * waiting for a workspace write lease, exposing queue position, holder summary, and instant cancel.
 */

import type { Turn } from "@pamu/contracts";
import { Clock, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";

export interface QueuedTurnBannerProps {
  turn: Turn;
  cancelling: boolean;
  disabled: boolean;
  onCancel: () => void;
}

// Displays FIFO write-lease queue waiting state and lets the user cancel the queued turn immediately.
export function QueuedTurnBanner({
  turn,
  cancelling,
  disabled,
  onCancel,
}: QueuedTurnBannerProps) {
  const { t } = useTranslation();
  const queue = turn.queue;
  const holderTitle =
    queue?.blocker.kind === "thread"
      ? queue.blocker.threadTitle?.trim() || null
      : null;

  return (
    <div className="shrink-0 px-6 pb-2">
      <div
        role="status"
        data-testid="queued-turn-banner"
        className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning bg-warning-surface px-4 py-2.5 text-warning-surface-foreground"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <Clock className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">
                {queue
                  ? t("writeLease.queuedTitle")
                  : t("writeLease.queuedWaitingCompactionTitle")}
              </span>
              {queue && (
                <StatusBadge
                  tone="warning"
                  data-testid="queued-turn-position"
                  className="bg-panel"
                >
                  {t("writeLease.queuedPosition", {
                    position: queue.position,
                  })}
                </StatusBadge>
              )}
            </div>
            <span className="text-sm leading-snug">
              {!queue
                ? t("writeLease.queuedWaitingCompactionDescription")
                : holderTitle
                  ? t("writeLease.queuedWaitingForNamed", {
                      holder: holderTitle,
                    })
                  : t("writeLease.queuedWaitingGeneric")}
            </span>
          </div>
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || cancelling}
          data-testid="queued-turn-cancel-button"
          onClick={onCancel}
          className="shrink-0 gap-1.5 border-warning bg-card text-foreground"
        >
          {cancelling ? <Spinner /> : <X />}
          <span>{t("writeLease.cancelQueuedAction")}</span>
        </Button>
      </div>
    </div>
  );
}
