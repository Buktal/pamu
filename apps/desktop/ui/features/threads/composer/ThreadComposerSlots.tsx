/**
 * Reusable composer tray slots for `ThreadComposerArea`:
 * draft truncation/storage error notices and the right-hand primary action cluster
 * (save queued follow-up edit, queue follow-up + stop, or send).
 */

import {
  ArrowUp,
  ArrowUpFromLine,
  Check,
  CornerUpRight,
  ListPlus,
  Square,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  MAX_QUEUED_FOLLOWUPS_PER_THREAD,
  type ThreadFollowupQueueControls,
} from "@/features/threads/submission/followupQueueStore";
import type { ThreadActivityState } from "@/features/threads/submission/threadActivityModel";
import { type ThreadDraftError, useSettingsStore } from "@/state";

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

// Renders queue-followup and steer/send-now controls alongside the stop CTA during active streaming.
function ActiveTurnQueueActions({
  activity,
  exitSettling,
  followupQueue,
  providerSupportsSteer,
  canSteerActiveTurn,
  isMac,
}: {
  activity: ThreadActivityState;
  exitSettling: boolean;
  followupQueue: ThreadFollowupQueueControls;
  providerSupportsSteer: boolean;
  canSteerActiveTurn: boolean;
  isMac: boolean;
}) {
  const { t } = useTranslation();
  const queuedCount = followupQueue.items.length;
  return (
    <>
      {queuedCount < MAX_QUEUED_FOLLOWUPS_PER_THREAD && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                data-testid="queue-followup-button"
                aria-label={t("thread.queueFollowupLabel")}
                disabled={exitSettling}
                onClick={followupQueue.onEnqueue}
                className="size-7 shrink-0 rounded-full"
              />
            }
          >
            <ListPlus className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <ShortcutTooltipContent
              label={t("thread.queueFollowupLabel")}
              shortcut="Enter"
              isMac={isMac}
            />
          </AppTooltipContent>
        </Tooltip>
      )}
      {canSteerActiveTurn && followupQueue.onSteerFromComposer ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                data-testid="steer-turn-button"
                aria-label={t("thread.steerTurnAria")}
                disabled={exitSettling}
                onClick={followupQueue.onSteerFromComposer}
                className="size-7 shrink-0 rounded-full"
              />
            }
          >
            <CornerUpRight className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <ShortcutTooltipContent
              label={t("thread.steerTurnTooltip")}
              shortcut={isMac ? "⌘↵" : "Ctrl+Enter"}
              isMac={isMac}
            />
          </AppTooltipContent>
        </Tooltip>
      ) : (
        followupQueue.onSendNowFromComposer && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  data-testid="send-now-followup-button"
                  aria-label={t("thread.sendNowFollowupAria")}
                  disabled={exitSettling || !activity.canInterrupt}
                  onClick={followupQueue.onSendNowFromComposer}
                  className="size-7 shrink-0 rounded-full"
                />
              }
            >
              <ArrowUpFromLine className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              {providerSupportsSteer ? (
                <span className="text-sm">
                  {t("thread.sendNowFollowupAria")}
                </span>
              ) : (
                <ShortcutTooltipContent
                  label={t("thread.sendNowFollowupAria")}
                  shortcut={isMac ? "⌘↵" : "Ctrl+Enter"}
                  isMac={isMac}
                />
              )}
            </AppTooltipContent>
          </Tooltip>
        )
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
  providerSupportsSteer = false,
  canSteerActiveTurn = false,
  compactionRunning = false,
  hasQueueableContent,
  onInterrupt,
  onSend,
}: {
  activity: ThreadActivityState;
  isSubmitting: boolean;
  exitSettling: boolean;
  followupQueue?: ThreadFollowupQueueControls;
  providerSupportsSteer?: boolean;
  canSteerActiveTurn?: boolean;
  compactionRunning?: boolean;
  hasQueueableContent: boolean;
  onInterrupt: () => void;
  onSend: () => void;
}) {
  const { t } = useTranslation();
  const isMac = useSettingsStore(
    (state) => state.hostInfo.platform === "macos",
  );
  const stopActionLabel = activity.isStopping
    ? t("thread.stoppingLabel")
    : t("thread.stopLabel");
  const editingQueuedFollowup = followupQueue?.editingSession ?? null;
  const queuedCount = followupQueue?.items.length ?? 0;

  const stopButton = (isPrimary: boolean) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={isPrimary ? "default" : "outline"}
            size="icon-md"
            aria-label={stopActionLabel}
            disabled={!activity.canInterrupt}
            onClick={onInterrupt}
            className="shrink-0 rounded-full"
          />
        }
      >
        {activity.isStopping ? (
          <AppSpinner className="size-4" />
        ) : (
          <Square className="size-3 fill-current" />
        )}
      </TooltipTrigger>
      <AppTooltipContent side="top">
        <span className="text-sm">{stopActionLabel}</span>
      </AppTooltipContent>
    </Tooltip>
  );

  if (editingQueuedFollowup && followupQueue) {
    return (
      <div className="flex items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                data-testid="composer-save-queued-edit-button"
                aria-label={t("thread.saveQueuedFollowupAction")}
                disabled={exitSettling}
                onClick={followupQueue.onSaveEdit}
                className="size-7 shrink-0 rounded-full"
              />
            }
          >
            <Check className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">
              {t("thread.saveQueuedFollowupAction")}
            </span>
          </AppTooltipContent>
        </Tooltip>
        {activity.activeTurnRunning && stopButton(false)}
      </div>
    );
  }

  if (activity.activeTurnRunning) {
    return (
      <div className="flex items-center gap-1.5">
        {followupQueue && hasQueueableContent && (
          <ActiveTurnQueueActions
            activity={activity}
            exitSettling={exitSettling}
            followupQueue={followupQueue}
            providerSupportsSteer={providerSupportsSteer}
            canSteerActiveTurn={canSteerActiveTurn}
            isMac={isMac}
          />
        )}
        {stopButton(true)}
      </div>
    );
  }

  if (compactionRunning && followupQueue) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-md"
              data-testid="queue-followup-button"
              aria-label={t("thread.queueFollowupLabel")}
              disabled={
                exitSettling ||
                isSubmitting ||
                !hasQueueableContent ||
                queuedCount >= MAX_QUEUED_FOLLOWUPS_PER_THREAD
              }
              onClick={followupQueue.onEnqueue}
              className="shrink-0 rounded-full"
            />
          }
        >
          {isSubmitting ? <AppSpinner /> : <ListPlus className="size-4" />}
        </TooltipTrigger>
        <AppTooltipContent side="top">
          <ShortcutTooltipContent
            label={t("thread.queueFollowupLabel")}
            shortcut="Enter"
            isMac={isMac}
          />
        </AppTooltipContent>
      </Tooltip>
    );
  }

  return (
    <Button
      type="button"
      size="icon-md"
      aria-label={t("thread.sendLabel")}
      disabled={activity.sendDisabled}
      onClick={onSend}
      className="shrink-0 rounded-full"
    >
      {isSubmitting ? <AppSpinner /> : <ArrowUp />}
    </Button>
  );
}
