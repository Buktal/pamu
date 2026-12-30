/**
 * Composer-docked streaming follow-up queue strip rendered directly above `ComposerTray`.
 * Exposes pause-reason resume controls, per-item Send now promotion, isolated inline editing,
 * hover reorder controls (when more than one item is queued), quote/attachment counts, and removal.
 */

import { cn } from "cn";
import {
  ArrowUpFromLine,
  ChevronDown,
  ChevronUp,
  Paperclip,
  Pencil,
  Quote,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import type {
  QueuedFollowupItem,
  ThreadFollowupQueueControls,
} from "@/features/threads/submission/followupQueueStore";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";

export interface QueuedFollowupsStripProps {
  controls: ThreadFollowupQueueControls;
  disabled?: boolean;
  /** Docks flush under the top edge of `ComposerTray`; set false above `InteractionDock`. */
  docked?: boolean;
}

// Renders one queued follow-up row with inline edit state, reorder arrows, Send now, edit, and remove actions.
function QueuedFollowupRow({
  item,
  index,
  totalCount,
  isEditing,
  isPendingImmediate,
  disabled,
  controls,
}: {
  item: QueuedFollowupItem;
  index: number;
  totalCount: number;
  isEditing: boolean;
  isPendingImmediate: boolean;
  disabled: boolean;
  controls: ThreadFollowupQueueControls;
}) {
  const { t } = useTranslation();
  const parsed = parsePromptSelectionQuotes(item.prompt);
  const attachmentCount = item.attachments.length;
  const quoteCount = parsed.quotes.length;
  const previewText =
    parsed.visiblePrompt.trim() ||
    (attachmentCount > 0
      ? t("thread.queuedFollowupAttachmentsOnly", { count: attachmentCount })
      : t("thread.queuedFollowupQuotesOnly", { count: quoteCount }));

  return (
    <div
      data-testid="queued-followup-item"
      data-editing={isEditing ? "true" : undefined}
      className={cn(
        "group/queue-row flex min-h-8 items-center justify-between gap-2 rounded-xl px-2.5 py-1 text-sm text-foreground transition-colors",
        isEditing ? "bg-selected" : "hover:bg-surface-hover",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 truncate">{previewText}</span>
        {quoteCount > 0 && (
          <span
            data-testid={`queued-followup-quotes-${item.id}`}
            className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground tabular-nums"
          >
            <Quote className="size-3" />
            <span>{quoteCount}</span>
          </span>
        )}
        {attachmentCount > 0 && (
          <span
            data-testid={`queued-followup-attachments-${item.id}`}
            className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground tabular-nums"
          >
            <Paperclip className="size-3" />
            <span>{attachmentCount}</span>
          </span>
        )}
      </div>

      {isEditing ? (
        <div
          role="status"
          data-testid="queued-followup-editing-banner"
          className="flex shrink-0 items-center gap-1.5"
        >
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Pencil className="size-3" />
            <span>{t("thread.editingQueuedFollowupInline")}</span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            data-testid="queued-followup-cancel-edit"
            onClick={controls.onCancelEdit}
          >
            {t("thread.cancelQueuedFollowupAction")}
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-0.5">
          {totalCount > 1 && (
            <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within/queue-row:opacity-100 group-hover/queue-row:opacity-100">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={disabled || index === 0}
                      data-testid={`queued-followup-up-${item.id}`}
                      aria-label={t("thread.moveQueuedFollowupUpAria")}
                      onClick={() => controls.onReorder(item.id, "up")}
                      className="rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                    />
                  }
                >
                  <ChevronUp className="size-3.5" />
                </TooltipTrigger>
                <AppTooltipContent side="top">
                  <span className="text-sm">
                    {t("thread.moveQueuedFollowupUpAria")}
                  </span>
                </AppTooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={disabled || index === totalCount - 1}
                      data-testid={`queued-followup-down-${item.id}`}
                      aria-label={t("thread.moveQueuedFollowupDownAria")}
                      onClick={() => controls.onReorder(item.id, "down")}
                      className="rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                    />
                  }
                >
                  <ChevronDown className="size-3.5" />
                </TooltipTrigger>
                <AppTooltipContent side="top">
                  <span className="text-sm">
                    {t("thread.moveQueuedFollowupDownAria")}
                  </span>
                </AppTooltipContent>
              </Tooltip>
            </div>
          )}

          {controls.onSendNow && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={
                disabled || isPendingImmediate || controls.canSendNow === false
              }
              data-testid={`queued-followup-send-now-${item.id}`}
              onClick={() => controls.onSendNow?.(item.id)}
              className={cn(
                "mr-0.5 h-6 gap-1 rounded-md px-2 text-xs font-medium text-foreground transition-opacity",
                !isPendingImmediate &&
                  "opacity-0 group-focus-within/queue-row:opacity-100 group-hover/queue-row:opacity-100",
              )}
            >
              {isPendingImmediate ? (
                <AppSpinner className="size-3" />
              ) : (
                <ArrowUpFromLine className="size-3" />
              )}
              <span>{t("thread.sendNowFollowupAction")}</span>
            </Button>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled}
                  data-testid={`queued-followup-edit-${item.id}`}
                  aria-label={t("thread.editQueuedFollowupAria")}
                  onClick={() => controls.onEdit(item.id)}
                  className="rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                />
              }
            >
              <Pencil className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">
                {t("thread.editQueuedFollowupAria")}
              </span>
            </AppTooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled}
                  data-testid={`queued-followup-remove-${item.id}`}
                  aria-label={t("thread.removeQueuedFollowupAria")}
                  onClick={() => controls.onRemove(item.id)}
                  className="rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                />
              }
            >
              <Trash2 className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">
                {t("thread.removeQueuedFollowupAria")}
              </span>
            </AppTooltipContent>
          </Tooltip>
        </div>
      )}
    </div>
  );
}

// Displays pending follow-up messages docked seamlessly above `ComposerTray` or standalone above interactions.
export function QueuedFollowupsStrip({
  controls,
  disabled = false,
  docked = true,
}: QueuedFollowupsStripProps) {
  const { t } = useTranslation();
  const { items, editingSession, pauseReason, pendingImmediateItemId } =
    controls;
  if (items.length === 0) return null;

  return (
    <div
      data-testid="queued-followups-strip"
      className={cn(
        "mx-auto flex w-full max-w-4xl flex-col gap-0.5 bg-surface",
        docked
          ? "-mb-3.5 rounded-t-2xl border-[0.5px] border-b-0 border-border px-2 pt-2 pb-5"
          : "mb-2 rounded-2xl border-[0.5px] border-border p-2",
      )}
    >
      {pauseReason && (
        <div
          role="status"
          data-testid="queued-followups-paused-bar"
          className="flex items-center justify-between gap-2 px-2.5 py-1 text-xs text-muted-foreground"
        >
          <span className="min-w-0 truncate">
            {pauseReason === "failed"
              ? t("thread.queuedFollowupsPausedFailed")
              : pauseReason === "restarted"
                ? t("thread.queuedFollowupsPausedRestarted")
                : t("thread.queuedFollowupsPausedStopped")}
          </span>
          {controls.onResumeQueue && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabled}
              data-testid="queued-followup-resume"
              onClick={controls.onResumeQueue}
              className="shrink-0"
            >
              {t("thread.resumeQueuedFollowupsAction")}
            </Button>
          )}
        </div>
      )}

      {items.map((item, idx) => (
        <QueuedFollowupRow
          key={item.id}
          item={item}
          index={idx}
          totalCount={items.length}
          isEditing={editingSession?.editingItemId === item.id}
          isPendingImmediate={pendingImmediateItemId === item.id}
          disabled={disabled}
          controls={controls}
        />
      ))}
    </div>
  );
}
