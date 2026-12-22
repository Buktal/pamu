/**
 * Reusable composer tray slots for `ThreadComposerArea`:
 * draft truncation/storage error notices and the right-hand primary action cluster
 * (save queued follow-up edit, queue follow-up + stop, or send).
 */

import { cn } from "cn";
import { ArrowUp, Check, ListPlus, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import {
  MAX_QUEUED_FOLLOWUPS,
  type ThreadFollowupQueueControls,
} from "@/features/threads/submission/followupQueueStore";
import type { ThreadActivityState } from "@/features/threads/submission/threadActivityModel";
import type { ThreadDraftError } from "@/state";

// Renders draft truncation and storage-error status alerts mounted inside the top of `ComposerTray`.
export function ComposerDraftNotices({
  draftTruncated,
  draftError,
  onDismissDraftTruncated,
  onDismissDraftError,
}: {
  draftTruncated: boolean;
  draftError: ThreadDraftError | null;
  onDismissDraftTruncated: () => void;
  onDismissDraftError?: () => void;
}) {
  const { t } = useTranslation();
  if (!draftTruncated && !draftError) return null;

  return (
    <>
      {draftTruncated && (
        <StatusAlert
          tone="warning"
          density="compact"
          data-testid="draft-truncated-notice"
          description={t("thread.draftTruncatedNotice")}
          className="rounded-none border-0 border-b border-border-subtle px-4 py-2"
          action={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={onDismissDraftTruncated}
              className="text-warning-surface-foreground hover:bg-surface-hover"
            >
              <X className="size-3" />
            </Button>
          }
        />
      )}
      {draftError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          data-testid="draft-storage-error-notice"
          description={
            draftError.detail
              ? `${t(draftError.key)}: ${draftError.detail}`
              : t(draftError.key)
          }
          className="rounded-none border-0 border-b border-border-subtle px-4 py-2"
          action={
            onDismissDraftError ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("errors.dismiss")}
                onClick={onDismissDraftError}
                className="text-destructive-surface-foreground hover:bg-surface-hover"
              >
                <X className="size-3" />
              </Button>
            ) : undefined
          }
        />
      )}
    </>
  );
}

// Renders the right-hand primary action cluster (save queued edit, queue follow-up + stop, or send).
export function ComposerSubmitControls({
  activity,
  isSubmitting,
  exitSettling,
  followupQueue,
  hasQueueableContent,
  onInterrupt,
  onSend,
}: {
  activity: ThreadActivityState;
  isSubmitting: boolean;
  exitSettling: boolean;
  followupQueue?: ThreadFollowupQueueControls;
  hasQueueableContent: boolean;
  onInterrupt: () => void;
  onSend: () => void;
}) {
  const { t } = useTranslation();
  const stopActionLabel = activity.isStopping
    ? t("thread.stoppingLabel")
    : t("thread.stopLabel");
  const editingQueuedFollowup = followupQueue?.editingSession ?? null;
  const queuedCount = followupQueue?.items.length ?? 0;

  const stopButton = (isPrimary: boolean) => (
    <Button
      type="button"
      variant={isPrimary ? undefined : "outline"}
      size="icon"
      aria-label={stopActionLabel}
      title={stopActionLabel}
      disabled={!activity.canInterrupt}
      onClick={onInterrupt}
      className={cn(
        "shrink-0 rounded-full",
        isPrimary &&
          "bg-primary text-primary-foreground hover:bg-primary-hover",
      )}
    >
      {activity.isStopping ? (
        <Spinner className="size-4" />
      ) : (
        <Square className="size-3 fill-current" />
      )}
    </Button>
  );

  if (editingQueuedFollowup && followupQueue) {
    return (
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="icon-sm"
          data-testid="composer-save-queued-edit-button"
          aria-label={t("thread.saveQueuedFollowupAction")}
          title={t("thread.saveQueuedFollowupAction")}
          disabled={exitSettling}
          onClick={followupQueue.onSaveEdit}
          className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
        >
          <Check className="size-3.5" />
        </Button>
        {activity.activeTurnRunning && stopButton(false)}
      </div>
    );
  }

  if (activity.activeTurnRunning) {
    return (
      <div className="flex items-center gap-1.5">
        {followupQueue &&
          hasQueueableContent &&
          queuedCount < MAX_QUEUED_FOLLOWUPS && (
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              data-testid="queue-followup-button"
              aria-label={t("thread.queueFollowupLabel")}
              title={t("thread.queueFollowupLabel")}
              disabled={exitSettling}
              onClick={followupQueue.onEnqueue}
              className="size-7 shrink-0 rounded-full"
            >
              <ListPlus className="size-3.5" />
            </Button>
          )}
        {stopButton(true)}
      </div>
    );
  }

  return (
    <Button
      type="button"
      size="icon"
      aria-label={t("thread.sendLabel")}
      disabled={activity.sendDisabled}
      onClick={onSend}
      className="shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
    >
      {isSubmitting ? <Spinner /> : <ArrowUp />}
    </Button>
  );
}
