/**
 * Renders the single-purpose About dialog reachable from the title bar Help menu or macOS menu.
 * Surfaces brand identity, copyable version, shared updater view-model status, release notes, and issue reporting.
 */

import {
  DEFAULT_RELEASES_PAGE_URL,
  type DesktopUpdateState,
  type HostInfo,
} from "@pamu/contracts";
import {
  AlertCircle,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { BrandBadge } from "@/components/shell-chrome";
import { Dialog } from "@/components/ui/dialog";
import { VersionCopyButton } from "@/components/VersionCopyButton";
import {
  type AboutUpdateStatusSummaryModel,
  type AboutUpdateViewModel,
  deriveAboutUpdateViewModel,
  getUpdateErrorContextKey,
  hasUpdaterError,
  resolveTargetUpdateVersion,
  useUpdaterStore,
} from "@/features/settings/updater";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  appToast,
  openBugReport,
  useDialogStore,
  useSettingsStore,
} from "@/state";

// Renders the concise localized updater status message and optional error ID inside AboutUpdateStatusRow.
function AboutUpdateStatusText({
  updateState,
  summary,
}: {
  updateState: DesktopUpdateState;
  summary: AboutUpdateStatusSummaryModel;
}) {
  const { t } = useTranslation();

  const [copiedErrorId, copyErrorId] = useCopyFeedback();

  if (hasUpdaterError(updateState)) {
    return (
      <div className="flex min-w-0 items-start gap-2 text-left text-sm text-destructive-surface-foreground">
        <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive-surface-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="break-words">
            {t(getUpdateErrorContextKey(updateState.errorContext))}
          </span>
          {updateState.errorId && (
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs tabular-nums text-subtle-foreground">
              <span className="break-all">
                {t("updater.errorIdLabel")}: {updateState.errorId}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("updater.copyErrorIdAction")}
                onClick={() => void copyErrorId(updateState.errorId ?? "")}
              >
                {copiedErrorId ? <Check className="text-success" /> : <Copy />}
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  switch (summary.kind) {
    case "up_to_date":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-foreground">
          <CheckCircle2 className="size-4 shrink-0 text-success" />
          <span className="truncate">{t("updater.statusUpToDate")}</span>
        </div>
      );
    case "available":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-foreground">
          <span className="truncate">
            {t("updater.statusAvailable", { version: summary.version })}
          </span>
        </div>
      );
    case "downloading":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-info-surface-foreground">
          <AppSpinner className="size-3.5 shrink-0 text-info-surface-foreground" />
          <span className="truncate tabular-nums">
            {summary.progressDetail
              ? t("updater.statusDownloadingProgress", {
                  version: summary.version,
                  progress: summary.progressDetail,
                })
              : t("updater.statusDownloading", { version: summary.version })}
          </span>
        </div>
      );
    case "downloaded":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-success-surface-foreground">
          <CheckCircle2 className="size-4 shrink-0 text-success" />
          <span className="truncate">
            {t("updater.statusDownloaded", { version: summary.version })}
          </span>
        </div>
      );
    case "checking":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <AppSpinner className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{t(summary.labelKey)}</span>
        </div>
      );
    case "settling":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-info-surface-foreground">
          <AppSpinner className="size-3.5 shrink-0 text-info-surface-foreground" />
          <span className="truncate">{t(summary.labelKey)}</span>
        </div>
      );
    case "disabled":
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-subtle-foreground">
          <span className="truncate">{t(summary.labelKey)}</span>
        </div>
      );
    default:
      return (
        <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <span className="truncate">{t("updater.statusIdle")}</span>
        </div>
      );
  }
}

// Renders the single borderless update status strip and action trigger backed by AboutUpdateViewModel.
function AboutUpdateStatusRow({
  updateState,
  viewModel,
  actionPending,
  onCheckForUpdates,
  onOpenUpdateDialog,
}: {
  updateState: DesktopUpdateState;
  viewModel: AboutUpdateViewModel;
  actionPending: boolean;
  onCheckForUpdates: () => void;
  onOpenUpdateDialog: () => void;
}) {
  const { t } = useTranslation();
  const hasError = hasUpdaterError(updateState);
  const targetVersion = resolveTargetUpdateVersion(updateState);
  const opensUpdateDialog =
    updateState.status === "available" ||
    updateState.status === "downloading" ||
    updateState.status === "downloaded" ||
    updateState.status === "preparing" ||
    updateState.status === "installing" ||
    (updateState.status === "error" &&
      (targetVersion !== null ||
        (updateState.errorContext !== null &&
          updateState.errorContext !== "check")));
  const showProgressLabel =
    updateState.status === "downloading" ||
    updateState.status === "preparing" ||
    updateState.status === "installing";
  const showChecking = viewModel.isChecking || actionPending;

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-surface-recessed px-3.5 py-2.5">
      <AboutUpdateStatusText
        updateState={updateState}
        summary={viewModel.statusSummary}
      />
      {opensUpdateDialog ? (
        <Button
          type="button"
          variant="outline"
          size="default"
          className="shrink-0"
          data-testid="about-dialog-view-update-button"
          onClick={onOpenUpdateDialog}
        >
          {t(
            showProgressLabel
              ? "updater.viewProgressAction"
              : "updater.viewUpdateAction",
          )}
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="default"
          className="shrink-0"
          disabled={viewModel.checkDisabled}
          data-testid="about-dialog-check-updates-button"
          onClick={onCheckForUpdates}
        >
          {showChecking ? (
            <AppSpinner data-icon="inline-start" />
          ) : (
            <RefreshCw data-icon="inline-start" />
          )}
          {t(
            showChecking
              ? "updater.checkingAction"
              : hasError
                ? "updater.retryCheckAction"
                : "updater.checkAction",
          )}
        </Button>
      )}
    </div>
  );
}

// Pure dialog body shared between AboutDialog and static-markup tests.
export function AboutDialogBody({
  hostInfo,
  updateState,
  actionPending = false,
  desktopHost = true,
  onCheckForUpdates,
  onOpenUpdateDialog,
  onOpenReleases,
  onReportBug,
}: {
  hostInfo: HostInfo;
  updateState: DesktopUpdateState;
  actionPending?: boolean;
  desktopHost?: boolean;
  onCheckForUpdates: () => void;
  onOpenUpdateDialog: () => void;
  onOpenReleases: () => void;
  onReportBug: () => void;
}) {
  const { t } = useTranslation();
  const viewModel = deriveAboutUpdateViewModel({
    hostInfo,
    updateState,
    actionPending,
    desktopHost,
  });

  return (
    <>
      <div className="flex flex-col items-center gap-2 pt-2 text-center">
        <BrandBadge className="size-12" />
        <AppDialogHeader className="items-center gap-1 pr-0 text-center">
          <AppDialogTitle className="tracking-tight">
            {t("about.title")}
          </AppDialogTitle>
          <AppDialogDescription className="text-subtle-foreground">
            {t("about.description")}
          </AppDialogDescription>
        </AppDialogHeader>
        <VersionCopyButton
          version={viewModel.displayVersion}
          testId="about-dialog-copy-version-button"
        />
      </div>

      <AboutUpdateStatusRow
        updateState={updateState}
        viewModel={viewModel}
        actionPending={actionPending}
        onCheckForUpdates={onCheckForUpdates}
        onOpenUpdateDialog={onOpenUpdateDialog}
      />

      <div className="grid grid-cols-2 gap-2">
        <Button
          type="button"
          variant="outline"
          size="lg"
          data-testid="about-dialog-releases-button"
          onClick={onOpenReleases}
        >
          <ExternalLink data-icon="inline-start" />
          {t("about.releasesAction")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="lg"
          data-testid="about-dialog-report-bug-button"
          onClick={onReportBug}
        >
          <Bug data-icon="inline-start" />
          {t("about.reportBugAction")}
        </Button>
      </div>
    </>
  );
}

// Centered modal presenting brand identity, copyable version, update status, and external links.
export function AboutDialog() {
  const open = useDialogStore((state) => state.aboutOpen);
  const setAboutOpen = useDialogStore((state) => state.setAboutOpen);
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const updateState = useUpdaterStore((state) => state.state);
  const actionPending = useUpdaterStore((state) => state.actionPending);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const setUpdateDialogOpen = useUpdaterStore((state) => state.setDialogOpen);

  return (
    <Dialog open={open} onOpenChange={setAboutOpen}>
      <AppDialogContent className="gap-5 p-6 max-w-md">
        <AboutDialogBody
          hostInfo={hostInfo}
          updateState={updateState}
          actionPending={actionPending}
          desktopHost={isDesktopHost()}
          onCheckForUpdates={() => void checkForUpdates()}
          onOpenUpdateDialog={() => {
            setAboutOpen(false);
            setUpdateDialogOpen(true);
          }}
          onOpenReleases={() =>
            void openExternalUrl(DEFAULT_RELEASES_PAGE_URL).catch((error) => {
              appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
            })
          }
          onReportBug={() =>
            openBugReport(
              updateState.errorId
                ? { errorId: updateState.errorId }
                : undefined,
            )
          }
        />
      </AppDialogContent>
    </Dialog>
  );
}
