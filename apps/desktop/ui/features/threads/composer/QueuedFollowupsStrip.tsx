/**
 * Streaming follow-up queue strip rendered directly above `ComposerTray`.
 * Exposes per-item isolated editing (preserving unsent drafts), up/down reordering,
 * attachment count indicators, removal controls, and an active edit-slot save/cancel bar.
 */

import { cn } from "cn";
import { ChevronDown, ChevronUp, Paperclip, Pencil, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  MAX_QUEUED_FOLLOWUPS,
  type ThreadFollowupQueueControls,
} from "@/features/threads/submission/followupQueueStore";

export interface QueuedFollowupsStripProps {
  controls: ThreadFollowupQueueControls;
  disabled?: boolean;
}

// Displays pending follow-up messages with edit, reorder, and remove controls plus edit-slot actions.
export function QueuedFollowupsStrip({
  controls,
  disabled = false,
}: QueuedFollowupsStripProps) {
  const { t } = useTranslation();
  const { items, editingSession, hasUnsentDraft } = controls;
  if (items.length === 0) return null;

  const editingIndex = editingSession
    ? items.findIndex((item) => item.id === editingSession.editingItemId)
    : -1;

  return (
    <div
      data-testid="queued-followups-strip"
      className="mx-auto mb-2 flex w-full max-w-4xl flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel px-3.5 py-2"
    >
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
        <span>
          {t("thread.queuedFollowupsHeading", {
            count: items.length,
            max: MAX_QUEUED_FOLLOWUPS,
          })}
        </span>
      </div>

      {editingSession && editingIndex >= 0 && (
        <div
          role="status"
          data-testid="queued-followup-editing-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-foreground"
        >
          <span className="min-w-0 flex-1 truncate">
            {hasUnsentDraft
              ? t("thread.editingQueuedFollowupPreservedNotice", {
                  index: editingIndex + 1,
                })
              : t("thread.editingQueuedFollowupNotice", {
                  index: editingIndex + 1,
                })}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              data-testid="queued-followup-save-edit"
              onClick={controls.onSaveEdit}
            >
              {t("thread.saveQueuedFollowupAction")}
            </Button>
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
        </div>
      )}

      <div className="flex flex-col gap-1">
        {items.map((item, idx) => {
          const isEditing = editingSession?.editingItemId === item.id;
          const attachmentCount = item.attachments?.length ?? 0;
          const previewText =
            item.text.trim() ||
            t("thread.queuedFollowupAttachmentsOnly", {
              count: attachmentCount,
            });
          return (
            <div
              key={item.id}
              data-testid="queued-followup-item"
              data-editing={isEditing ? "true" : undefined}
              className={cn(
                "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1 text-xs text-foreground transition-colors",
                isEditing
                  ? "border-border-hover bg-selected"
                  : "border-transparent bg-surface",
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="shrink-0 font-mono text-subtle-foreground">
                  {idx + 1}.
                </span>
                <span className="min-w-0 truncate">{previewText}</span>
                {attachmentCount > 0 && (
                  <span
                    data-testid={`queued-followup-attachments-${item.id}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-panel px-1.5 py-0.5 text-muted-foreground"
                  >
                    <Paperclip className="size-3" />
                    <span>{attachmentCount}</span>
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={disabled || idx === 0}
                        data-testid={`queued-followup-up-${item.id}`}
                        aria-label={t("thread.moveQueuedFollowupUpAria")}
                        onClick={() => controls.onReorder(item.id, "up")}
                        className="rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground"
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
                        disabled={disabled || idx === items.length - 1}
                        data-testid={`queued-followup-down-${item.id}`}
                        aria-label={t("thread.moveQueuedFollowupDownAria")}
                        onClick={() => controls.onReorder(item.id, "down")}
                        className="rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground"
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
                        className="rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground"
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
                        className="rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                      />
                    }
                  >
                    <X className="size-3.5" />
                  </TooltipTrigger>
                  <AppTooltipContent side="top">
                    <span className="text-sm">
                      {t("thread.removeQueuedFollowupAria")}
                    </span>
                  </AppTooltipContent>
                </Tooltip>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
