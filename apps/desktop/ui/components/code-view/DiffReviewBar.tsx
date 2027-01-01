/**
 * Sticky bottom review bar displayed in `GitDiffViewerPane` and `CheckpointDiffPane` whenever
 * one or more pending inline diff comments exist for the active workspace execution root.
 */
import { MessageSquareCode, SendHorizontal } from "lucide-react";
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
  onClear: () => void;
  onSubmit: () => void;
}

// Renders the sticky bottom batch-submission bar for pending inline diff comments.
export function DiffReviewBar({
  totalCount,
  fileCount,
  outdatedCount = 0,
  submitting = false,
  onClear,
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

  return (
    <div
      data-testid="diff-review-bar"
      className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-panel px-3 py-2"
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
              {submitting
                ? t("diffComments.sendingComments")
                : t("diffComments.sendComments", { count: totalCount })}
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
      </div>
    </div>
  );
}
