/**
 * Desktop update modal dialog presenting version metadata, sanitized Markdown release notes,
 * streaming download progress, retryable error details with Pamu Error ID, Linux `.deb` fallback links,
 * and shared task confirmation before guarded installer handoff.
 */

import type { DesktopUpdateState } from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  CalendarDays,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { MarkdownContent } from "@/components/markdown";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { BrandBadge } from "@/components/shell-chrome";
import {
  TaskConfirmationBody,
  type TaskConfirmationBodyProps,
  TaskConfirmationDialog,
} from "@/components/task-confirmation";
import { Dialog } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { appToast, openBugReport } from "@/state";
import { UpdaterErrorBanner } from "./UpdaterErrorBanner";
import {
  extractUpdateDialogReleaseNotes,
  formatDownloadProgressSummary,
  formatPackagingKindLabel,
  formatReleaseDate,
} from "./updaterFormat";
import {
  type PendingUpdateInstallConfirmation,
  useUpdaterStore,
} from "./updaterStore";
import {
  deriveUpdateDialogViewModel,
  type UpdateDialogViewModel,
} from "./updaterViewModel";

export interface UpdateStatusDialogBodyProps {
  state: DesktopUpdateState;
  actionPending: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  onClose: () => void;
  onCheckForUpdates: () => void;
  onDownloadUpdate: () => void;
  onRequestInstall: () => void;
  onConfirmInstall: () => void;
  onCancelConfirmation: () => void;
  onOpenExternalUrl: (url: string) => void;
  onReportUpdateError: () => void;
}

// Derives updater-specific task confirmation copy and actions.
function updateConfirmationProps(
  props: Pick<
    UpdateStatusDialogBodyProps,
    "actionPending" | "onConfirmInstall" | "onCancelConfirmation"
  > & {
    confirmation: PendingUpdateInstallConfirmation;
    viewModel: UpdateDialogViewModel;
  },
  t: TFunction,
): TaskConfirmationBodyProps {
  return {
    summary: props.confirmation.summary,
    busy: props.actionPending || props.viewModel.hostLocked,
    tone: "warning",
    title: t(props.viewModel.titleKey),
    description: t(props.viewModel.descriptionKey),
    cancelLabel: t("updater.confirmBackAction"),
    confirmLabel: t("updater.confirmRestartAction"),
    confirmIcon: <RotateCcw data-icon="inline-start" />,
    onCancel: props.onCancelConfirmation,
    onConfirm: props.onConfirmInstall,
  };
}

// Renders the primary action button inside the non-confirmation update dialog footer.
function UpdateDialogPrimaryAction({
  viewModel,
  actionPending,
  onCheckForUpdates,
  onDownloadUpdate,
  onRequestInstall,
  onOpenExternalUrl,
}: {
  viewModel: UpdateDialogViewModel;
  actionPending: boolean;
  onCheckForUpdates: () => void;
  onDownloadUpdate: () => void;
  onRequestInstall: () => void;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();
  const { primaryAction, externalDownloadUrl } = viewModel;

  if (primaryAction.kind === "manual_download") {
    return (
      <Button
        type="button"
        variant="default"
        onClick={() => onOpenExternalUrl(externalDownloadUrl)}
      >
        <ExternalLink data-icon="inline-start" />
        <span>{t(primaryAction.labelKey)}</span>
      </Button>
    );
  }
  if (primaryAction.kind === "install") {
    return (
      <Button
        type="button"
        variant="default"
        disabled={actionPending}
        onClick={onRequestInstall}
      >
        {actionPending ? (
          <AppSpinner className="size-3.5" />
        ) : (
          <RotateCcw data-icon="inline-start" />
        )}
        <span>{t(primaryAction.labelKey)}</span>
      </Button>
    );
  }
  if (primaryAction.kind === "download") {
    return (
      <Button
        type="button"
        variant="default"
        disabled={actionPending}
        onClick={onDownloadUpdate}
      >
        {actionPending ? (
          <AppSpinner className="size-3.5" />
        ) : (
          <Download data-icon="inline-start" />
        )}
        <span>{t(primaryAction.labelKey)}</span>
      </Button>
    );
  }
  if (primaryAction.kind === "check") {
    return (
      <Button
        type="button"
        variant="default"
        disabled={actionPending}
        onClick={onCheckForUpdates}
      >
        {actionPending ? (
          <AppSpinner className="size-3.5" />
        ) : (
          <RefreshCw data-icon="inline-start" />
        )}
        <span>{t(primaryAction.labelKey)}</span>
      </Button>
    );
  }
  return null;
}

// Renders the action footer appropriate for the current update phase or safe-exit confirmation step.
function UpdateDialogFooter({
  viewModel,
  actionPending,
  onClose,
  onCheckForUpdates,
  onDownloadUpdate,
  onRequestInstall,
  onOpenExternalUrl,
}: Omit<
  UpdateStatusDialogBodyProps,
  | "state"
  | "pendingInstallConfirmation"
  | "onReportUpdateError"
  | "onConfirmInstall"
  | "onCancelConfirmation"
> & {
  viewModel: UpdateDialogViewModel;
}) {
  const { t } = useTranslation();

  return (
    <AppDialogFooter className="gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={viewModel.hostLocked}
        onClick={onClose}
      >
        {t(viewModel.secondaryActionLabelKey)}
      </Button>
      <UpdateDialogPrimaryAction
        viewModel={viewModel}
        actionPending={actionPending}
        onCheckForUpdates={onCheckForUpdates}
        onDownloadUpdate={onDownloadUpdate}
        onRequestInstall={onRequestInstall}
        onOpenExternalUrl={onOpenExternalUrl}
      />
    </AppDialogFooter>
  );
}

// Renders the update dialog header with version transition, packaging badge, and localized release date.
function UpdateDialogHeaderSection({
  state,
  viewModel,
  packagingLabel,
}: {
  state: DesktopUpdateState;
  viewModel: UpdateDialogViewModel;
  packagingLabel: string;
}) {
  const { t, i18n } = useTranslation();
  const releaseDateLabel = formatReleaseDate(state.releaseDate, i18n.language);

  return (
    <AppDialogHeader>
      <div className="flex items-start gap-3">
        {viewModel.headerTone === "warning" ? (
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-warning/30 bg-warning-surface text-warning-surface-foreground">
            <AlertTriangle className="size-4" />
          </div>
        ) : viewModel.headerTone === "info" ? (
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-info/30 bg-info-surface text-info-surface-foreground">
            <AppSpinner className="size-4" />
          </div>
        ) : (
          <BrandBadge className="mt-0.5 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <AppDialogTitle>
            {t(viewModel.titleKey, { version: viewModel.headerVersion })}
          </AppDialogTitle>
          <div className="flex flex-wrap items-center gap-2">
            {viewModel.targetVersion && (
              <StatusBadge
                tone="neutral"
                className="font-mono text-foreground tabular-nums"
              >
                {t("updater.versionTransition", {
                  current: state.currentVersion,
                  target: viewModel.targetVersion,
                })}
              </StatusBadge>
            )}
            <StatusBadge tone="neutral" className="font-normal">
              {packagingLabel}
            </StatusBadge>
            {releaseDateLabel && (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <CalendarDays className="size-3 shrink-0" />
                <span>{releaseDateLabel}</span>
              </span>
            )}
          </div>
        </div>
      </div>
      <AppDialogDescription>{t(viewModel.descriptionKey)}</AppDialogDescription>
    </AppDialogHeader>
  );
}

// Renders main body content (error banner, manual `.deb` notice, streaming progress bar, or release notes).
function UpdateDialogMainContent({
  state,
  viewModel,
  packagingLabel,
  onReportUpdateError,
}: {
  state: DesktopUpdateState;
  viewModel: UpdateDialogViewModel;
  packagingLabel: string;
  onReportUpdateError: () => void;
}) {
  const { t } = useTranslation();
  const { percent, detailLabel } = formatDownloadProgressSummary(
    state.downloadProgress,
  );

  return (
    <div className="flex flex-col gap-3">
      <UpdaterErrorBanner
        state={state}
        testId="update-dialog-error"
        onReportIssue={onReportUpdateError}
      />

      {viewModel.showManualDownloadBanner && (
        <StatusAlert
          tone="info"
          data-testid="update-dialog-manual-download"
          title={t("updater.manualUpdateTitle", { packaging: packagingLabel })}
          description={t("updater.manualUpdateDescription")}
          className="rounded-xl px-3.5 py-3"
        />
      )}

      {viewModel.bodyMode === "downloading" ? (
        <section
          data-testid="update-dialog-progress"
          aria-live="polite"
          className="flex flex-col gap-2 rounded-lg bg-surface-recessed px-4 py-3"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium text-foreground">
              {t("updater.downloadProgressLabel")}
            </span>
            {detailLabel && (
              <span className="font-mono text-sm tabular-nums text-muted-foreground">
                {detailLabel}
              </span>
            )}
          </div>
          <Progress value={percent} className="h-1.5 w-full" />
        </section>
      ) : (
        (() => {
          const dialogNotes = extractUpdateDialogReleaseNotes(
            state.releaseNotes,
          );
          const showNotes =
            state.status === "available" ||
            state.status === "downloaded" ||
            dialogNotes.length > 0;
          if (!showNotes) return null;
          return (
            <section className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t("updater.releaseNotesHeading")}
              </span>
              <div className="max-h-56 overflow-y-auto rounded-lg bg-surface-recessed px-4 py-3">
                {dialogNotes.length > 0 ? (
                  <MarkdownContent content={dialogNotes} className="text-sm" />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t("updater.releaseNotesEmpty")}
                  </p>
                )}
              </div>
            </section>
          );
        })()
      )}
    </div>
  );
}

// Composes update status metadata, release notes, progress and guarded host actions.
export function UpdateStatusDialogBody(props: UpdateStatusDialogBodyProps) {
  const { state, pendingInstallConfirmation } = props;
  const { t } = useTranslation();
  const packagingLabel = formatPackagingKindLabel(state.packagingKind, t);
  const viewModel = deriveUpdateDialogViewModel({
    state,
    pendingInstallConfirmation,
  });

  if (
    pendingInstallConfirmation &&
    viewModel.footerMode === "confirm_active_work"
  ) {
    return (
      <TaskConfirmationBody
        {...updateConfirmationProps(
          {
            actionPending: props.actionPending,
            onConfirmInstall: props.onConfirmInstall,
            onCancelConfirmation: props.onCancelConfirmation,
            confirmation: pendingInstallConfirmation,
            viewModel,
          },
          t,
        )}
      />
    );
  }

  return (
    <>
      <UpdateDialogHeaderSection
        state={state}
        viewModel={viewModel}
        packagingLabel={packagingLabel}
      />

      {viewModel.bodyMode === "settling" ? (
        <div
          data-testid="update-dialog-settling"
          className="flex items-center gap-2.5 rounded-lg bg-surface-recessed px-4 py-3 text-sm text-foreground"
        >
          <AppSpinner className="size-4 shrink-0" />
          <span>{t(viewModel.settlingStatusKey)}</span>
        </div>
      ) : (
        <AppDialogBody className="-mx-3 -my-2 px-3 py-2 [scrollbar-gutter:auto]">
          <UpdateDialogMainContent
            state={state}
            viewModel={viewModel}
            packagingLabel={packagingLabel}
            onReportUpdateError={props.onReportUpdateError}
          />
        </AppDialogBody>
      )}

      <UpdateDialogFooter
        viewModel={viewModel}
        actionPending={props.actionPending}
        onClose={props.onClose}
        onCheckForUpdates={props.onCheckForUpdates}
        onDownloadUpdate={props.onDownloadUpdate}
        onRequestInstall={props.onRequestInstall}
        onOpenExternalUrl={props.onOpenExternalUrl}
      />
    </>
  );
}

// Store-connected desktop update modal mounted at the root shell level.
export function UpdateStatusDialog() {
  const { t } = useTranslation();
  const state = useUpdaterStore((store) => store.state);
  const open = useUpdaterStore((store) => store.dialogOpen);
  const actionPending = useUpdaterStore((store) => store.actionPending);
  const pendingInstallConfirmation = useUpdaterStore(
    (store) => store.pendingInstallConfirmation,
  );
  const setDialogOpen = useUpdaterStore((store) => store.setDialogOpen);
  const checkForUpdates = useUpdaterStore((store) => store.checkForUpdates);
  const downloadUpdate = useUpdaterStore((store) => store.downloadUpdate);
  const installUpdateAndRestart = useUpdaterStore(
    (store) => store.installUpdateAndRestart,
  );
  const clearPendingInstallConfirmation = useUpdaterStore(
    (store) => store.clearPendingInstallConfirmation,
  );

  const viewModel = deriveUpdateDialogViewModel({
    state,
    pendingInstallConfirmation,
  });

  if (
    pendingInstallConfirmation &&
    viewModel.footerMode === "confirm_active_work"
  ) {
    return (
      <TaskConfirmationDialog
        open={open}
        onDismiss={() => setDialogOpen(false)}
        {...updateConfirmationProps(
          {
            confirmation: pendingInstallConfirmation,
            actionPending,
            viewModel,
            onConfirmInstall: () => void installUpdateAndRestart(true),
            onCancelConfirmation: clearPendingInstallConfirmation,
          },
          t,
        )}
      />
    );
  }

  return (
    <Dialog open={open} onOpenChange={setDialogOpen}>
      <AppDialogContent
        showCloseButton={!viewModel.locked}
        className="flex max-h-[85dvh] flex-col gap-4 overflow-hidden sm:max-w-lg"
      >
        <UpdateStatusDialogBody
          state={state}
          actionPending={actionPending}
          pendingInstallConfirmation={pendingInstallConfirmation}
          onClose={() => setDialogOpen(false)}
          onCheckForUpdates={() => void checkForUpdates()}
          onDownloadUpdate={() => void downloadUpdate()}
          onRequestInstall={() => void installUpdateAndRestart(false)}
          onConfirmInstall={() => void installUpdateAndRestart(true)}
          onCancelConfirmation={clearPendingInstallConfirmation}
          onOpenExternalUrl={(url) =>
            void openExternalUrl(url).catch((error) => {
              appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
            })
          }
          onReportUpdateError={() =>
            openBugReport({
              errorId: state.errorId,
            })
          }
        />
      </AppDialogContent>
    </Dialog>
  );
}
