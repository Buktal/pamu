/**
 * Docked status banner rendered directly above ThreadComposerArea when the active turn is queued
 * waiting for a workspace write lease, exposing queue position, holder summary, and instant cancel.
 */

import type { Turn } from "@pamu/contracts";
import { Clock, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";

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
      <StatusAlert
        tone="warning"
        role="status"
        data-testid="queued-turn-banner"
        icon={<Clock />}
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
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
        }
        description={
          !queue
            ? t("writeLease.queuedWaitingCompactionDescription")
            : holderTitle
              ? t("writeLease.queuedWaitingForNamed", {
                  holder: holderTitle,
                })
              : t("writeLease.queuedWaitingGeneric")
        }
        action={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || cancelling}
            data-testid="queued-turn-cancel-button"
            onClick={onCancel}
            className="shrink-0 gap-1.5"
          >
            {cancelling ? <AppSpinner /> : <X />}
            <span>{t("writeLease.cancelQueuedAction")}</span>
          </Button>
        }
        className="mx-auto w-full max-w-4xl items-center rounded-2xl px-4 py-2.5"
      />
    </div>
  );
}
