/**
 * Restrained TitleBar update indicator pill rendered only when an update is
 * available, actively downloading, or downloaded and verified for restart.
 */

import type { DesktopUpdateState } from "@pamu/contracts";
import { cn } from "cn";
import { ArrowDownToLine } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import {
  formatDownloadProgressSummary,
  resolveTargetUpdateVersion,
  shouldShowTitleBarUpdatePill,
} from "./updaterFormat";
import { useUpdaterStore } from "./updaterStore";

export interface UpdateStatusButtonViewProps {
  state: DesktopUpdateState;
  onOpenDialog: () => void;
  className?: string;
}

// Stateless restrained TitleBar update pill strictly styled with DESIGN.md semantic tokens.
export function UpdateStatusButtonView({
  state,
  onOpenDialog,
  className,
}: UpdateStatusButtonViewProps) {
  const { t } = useTranslation();

  if (!shouldShowTitleBarUpdatePill(state.status)) {
    return null;
  }

  const targetVersion =
    resolveTargetUpdateVersion(state) ?? state.currentVersion;
  const isDownloading = state.status === "downloading";
  const isDownloaded = state.status === "downloaded";
  const { percent, detailLabel } = formatDownloadProgressSummary(
    state.downloadProgress,
  );

  const pillLabel = isDownloading
    ? state.downloadProgress &&
      (state.downloadProgress.percent !== null ||
        state.downloadProgress.totalBytes !== null)
      ? `${percent}%`
      : t("updater.pillDownloading")
    : isDownloaded
      ? t("updater.pillReady")
      : t("updater.pillAvailable");

  const tooltipLabel = isDownloading
    ? detailLabel
      ? t("updater.pillTooltipDownloading", {
          version: targetVersion,
          progress: detailLabel,
        })
      : t("updater.pillTooltipDownloadingSimple", { version: targetVersion })
    : isDownloaded
      ? t("updater.pillTooltipReady", { version: targetVersion })
      : t("updater.pillTooltipAvailable", { version: targetVersion });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="titlebar-update-pill"
            aria-label={tooltipLabel}
            onClick={onOpenDialog}
            className={cn(
              "mr-1 h-6 gap-1.5 rounded-full border px-2 font-medium transition-colors",
              isDownloading
                ? "border-info/30 bg-info-surface text-info-surface-foreground hover:bg-surface-hover"
                : "border-success/30 bg-success-surface text-success-surface-foreground hover:bg-surface-hover",
              className,
            )}
          />
        }
      >
        {isDownloading ? (
          <AppSpinner className="size-3 shrink-0" />
        ) : (
          <ArrowDownToLine aria-hidden="true" className="shrink-0" />
        )}
        <span className="tabular-nums">{pillLabel}</span>
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">{tooltipLabel}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Store-connected TitleBar update indicator opening the UpdateStatusDialog on click.
export function UpdateStatusButton({ className }: { className?: string }) {
  const state = useUpdaterStore((store) => store.state);
  const setDialogOpen = useUpdaterStore((store) => store.setDialogOpen);

  return (
    <UpdateStatusButtonView
      state={state}
      onOpenDialog={() => setDialogOpen(true)}
      className={className}
    />
  );
}
