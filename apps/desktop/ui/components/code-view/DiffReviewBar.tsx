/**
 * Sticky bottom review bar displayed in `WorkspaceFilePreviewPane`, `GitDiffViewerPane`, and
 * `CheckpointDiffPane` whenever one or more pending inline comments exist for the active scope.
 */
import { ListPlus, MessageSquareCode, SendHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

export interface DiffReviewBarProps {
  totalCount: number;
  fileCount: number;
  outdatedCount?: number;
  submitting?: boolean;
  canSendNow?: boolean;
  onClear: () => void;
  onAddToDraft?: () => void;
  onSubmit: () => void;
}

// Renders the sticky bottom summary bar supporting Clear, Add to draft, and Send now actions.
export function DiffReviewBar({
  totalCount,
  fileCount,
  outdatedCount = 0,
  submitting = false,
  canSendNow = true,
  onClear,
  onAddToDraft,
  onSubmit,
}: DiffReviewBarProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );

  if (totalCount <= 0) return null;

  const shortcutLabel = formatShortcutLabel(
    getShortcutSpec("submit-diff-review"),
    platform,
    shortcutOverrides,
  );
  const submitLabel = onAddToDraft
    ? t("diffComments.sendNow")
    : t("diffComments.sendComments", { count: totalCount });

  return (
    <div
      data-testid="diff-review-bar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-panel px-3 py-2"
    >
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <MessageSquareCode className="size-3.5 shrink-0 text-primary-surface-foreground" />
        <span className="truncate font-medium text-foreground tabular-nums">
          {t("diffComments.pendingSummary", { count: totalCount })}
          {fileCount > 1
            ? t("diffComments.pendingFilesSuffix", { files: fileCount })
            : ""}
          {outdatedCount > 0
            ? t("diffComments.outdatedCountSuffix", { count: outdatedCount })
            : ""}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="diff-review-clear"
          disabled={submitting}
          onClick={onClear}
        >
          {t("diffComments.clearAll")}
        </Button>
        {onAddToDraft && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="diff-review-add-to-draft"
            disabled={submitting}
            onClick={onAddToDraft}
            className="gap-1.5"
          >
            <ListPlus className="size-3.5" />
            <span>{t("diffComments.addToDraft")}</span>
          </Button>
        )}
        {canSendNow && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="diff-review-submit"
                  disabled={submitting}
                  onClick={onSubmit}
                  className="gap-1.5"
                />
              }
            >
              {submitting ? (
                <AppSpinner className="size-3.5" />
              ) : (
                <SendHorizontal className="size-3.5" />
              )}
              <span>
                {submitting ? t("diffComments.sendingComments") : submitLabel}
              </span>
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <ShortcutTooltipContent
                label={t("diffComments.sendComments", { count: totalCount })}
                shortcut={shortcutLabel}
                isMac={platform === "macos"}
              />
            </AppTooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
