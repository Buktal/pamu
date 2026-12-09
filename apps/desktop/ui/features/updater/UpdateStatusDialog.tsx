/**
 * Desktop update modal dialog presenting version metadata, sanitized Markdown release notes,
 * streaming download progress, retryable error details with Pamu Error ID, Linux `.deb` fallback links,
 * and safe-exit confirmation when active Agent turns, pending approvals, or unsaved buffers are present.
 */

import type { DesktopUpdateState } from "@pamu/contracts";
import {
  AlertTriangle,
  CalendarDays,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Save,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import { MarkdownContent } from "@/components/markdown";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { openBugReport } from "@/features/shell/diagnostics";
import { ExitPendingWorkSummary } from "@/features/shell/lifecycle";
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
  savingUnsaved?: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  onClose: () => void;
  onCheckForUpdates: () => void;
  onDownloadUpdate: () => void;
  onRequestInstall: () => void;
  onConfirmInstall: () => void;
  onSaveAllAndConfirmInstall?: () => void;
  onDiscardAndConfirmInstall?: () => void;
  onCancelConfirmation: () => void;
  onReturnToEditing?: () => void;
  onOpenExternalUrl: (url: string) => void;
  onReportUpdateError: () => void;
}

// Renders active turns, pending approvals/questions, active worktree creations, checkpoint restores, Git deliveries, and unsaved files blocking immediate update restart.
function UpdateDialogExitConfirmSection({
  confirmation,
}: {
  confirmation: PendingUpdateInstallConfirmation;
}) {
  const { t } = useTranslation();
  const activeTurns = confirmation.summary.activeTurns;
  const pendingInteractions = confirmation.summary.pendingInteractions;
  const activeWorktreeCreations =
    confirmation.summary.activeWorktreeCreations ?? [];
  const activeCheckpointRestores =
    confirmation.summary.activeCheckpointRestores ?? [];
  const activeGitDeliveries = confirmation.summary.activeGitDeliveries ?? [];
  const activeCompactions = confirmation.summary.activeCompactions ?? [];
  const activeTerminals = confirmation.summary.activeTerminals ?? [];
  const activeLocalGitWrites = confirmation.summary.activeLocalGitWrites ?? [];
  const activeMcpToolCalls = confirmation.summary.activeMcpToolCalls ?? [];
  const activeInstallerTasks = confirmation.summary.activeInstallerTasks ?? [];
  const unsavedFiles = confirmation.summary.unsavedFiles;
  const hasDetailedItems =
    activeTurns.length > 0 ||
    pendingInteractions.length > 0 ||
    activeWorktreeCreations.length > 0 ||
    activeCheckpointRestores.length > 0 ||
    activeGitDeliveries.length > 0 ||
    activeCompactions.length > 0 ||
    activeTerminals.length > 0 ||
    activeLocalGitWrites.length > 0 ||
    activeMcpToolCalls.length > 0 ||
    activeInstallerTasks.length > 0 ||
    unsavedFiles.length > 0;

  return (
    <div
      data-testid="update-dialog-exit-confirm"
      className="flex max-h-60 flex-col gap-3 overflow-y-auto py-1"
    >
      {!hasDetailedItems && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          className="rounded-xl px-3.5 py-2.5"
          description={
            confirmation.unsavedFiles > 0
              ? t("updater.unsavedConfirmSummary", {
                  turns: confirmation.activeTurns,
                  approvals: confirmation.pendingApprovals,
                  unsaved: confirmation.unsavedFiles,
                })
              : t("updater.confirmActiveSummary", {
                  turns: confirmation.activeTurns,
                  approvals: confirmation.pendingApprovals,
                })
          }
        />
      )}
      <ExitPendingWorkSummary
        activeTurns={activeTurns}
        pendingInteractions={pendingInteractions}
        activeWorktreeCreations={activeWorktreeCreations}
        activeCheckpointRestores={activeCheckpointRestores}
        activeGitDeliveries={activeGitDeliveries}
        activeCompactions={activeCompactions}
        activeTerminals={activeTerminals}
        activeLocalGitWrites={activeLocalGitWrites}
        activeMcpToolCalls={activeMcpToolCalls}
        activeInstallerTasks={activeInstallerTasks}
        unsavedFiles={unsavedFiles}
      />
    </div>
  );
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
          <Spinner className="size-3.5" />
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
          <Spinner className="size-3.5" />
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
          <Spinner className="size-3.5" />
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
  savingUnsaved = false,
  onClose,
  onCheckForUpdates,
  onDownloadUpdate,
  onRequestInstall,
  onConfirmInstall,
  onSaveAllAndConfirmInstall,
  onDiscardAndConfirmInstall,
  onCancelConfirmation,
  onReturnToEditing,
  onOpenExternalUrl,
}: Omit<
  UpdateStatusDialogBodyProps,
  "state" | "pendingInstallConfirmation" | "onReportUpdateError"
> & {
  viewModel: UpdateDialogViewModel;
}) {
  const { t } = useTranslation();

  if (viewModel.footerMode === "confirm_unsaved") {
    return (
      <DialogFooter className="flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          data-testid="update-unsaved-return-button"
          disabled={actionPending}
          onClick={onReturnToEditing ?? onCancelConfirmation}
        >
          {t("updater.unsavedReturnAction")}
        </Button>
        <Button
          type="button"
          variant="destructive-outline"
          data-testid="update-unsaved-discard-button"
          disabled={actionPending}
          onClick={onDiscardAndConfirmInstall ?? onConfirmInstall}
        >
          {t("updater.unsavedDiscardAndRestartAction")}
        </Button>
        <Button
          type="button"
          variant="default"
          data-testid="update-unsaved-save-button"
          disabled={actionPending}
          onClick={onSaveAllAndConfirmInstall ?? onConfirmInstall}
        >
          {savingUnsaved ? (
            <>
              <Spinner className="size-3.5" />
              <span>{t("updater.unsavedSavingAction")}</span>
            </>
          ) : actionPending ? (
            <>
              <Spinner className="size-3.5" />
              <span>{t("updater.unsavedSaveAndRestartAction")}</span>
            </>
          ) : (
            <>
              <Save data-icon="inline-start" />
              <span>{t("updater.unsavedSaveAndRestartAction")}</span>
            </>
          )}
        </Button>
      </DialogFooter>
    );
  }

  if (viewModel.footerMode === "confirm_active_work") {
    return (
      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={actionPending}
          onClick={onCancelConfirmation}
        >
          {t("updater.confirmBackAction")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={actionPending}
          onClick={onConfirmInstall}
        >
          {actionPending ? (
            <Spinner className="size-3.5" />
          ) : (
            <RotateCcw data-icon="inline-start" />
          )}
          <span>{t("updater.confirmRestartAction")}</span>
        </Button>
      </DialogFooter>
    );
  }

  return (
    <DialogFooter className="gap-2">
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
    </DialogFooter>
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
    <DialogHeader>
      <div className="flex items-start gap-3">
        {viewModel.headerTone === "warning" ? (
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-warning bg-warning-surface text-warning">
            <AlertTriangle className="size-4" />
          </div>
        ) : viewModel.headerTone === "info" ? (
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-info bg-info-surface text-info">
            <Spinner className="size-4" />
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
              <span className="inline-flex items-center gap-1 text-ui-xs text-muted-foreground">
                <CalendarDays className="size-3 shrink-0" />
                <span>{releaseDateLabel}</span>
              </span>
            )}
          </div>
        </div>
      </div>
      <AppDialogDescription>{t(viewModel.descriptionKey)}</AppDialogDescription>
    </DialogHeader>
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
          className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-card px-4 py-3"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-ui-control font-medium text-card-foreground">
              {t("updater.downloadProgressLabel")}
            </span>
            {detailLabel && (
              <span className="font-mono text-ui-sm tabular-nums text-muted-foreground">
                {detailLabel}
              </span>
            )}
          </div>
          <Progress value={percent} className="w-full" />
        </section>
      ) : (
        <section className="flex flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("updater.releaseNotesHeading")}
          </span>
          <div className="max-h-56 overflow-y-auto rounded-xl border border-border-subtle bg-card px-4 py-3">
            {(() => {
              const dialogNotes = extractUpdateDialogReleaseNotes(
                state.releaseNotes,
              );
              return dialogNotes.length > 0 ? (
                <MarkdownContent content={dialogNotes} className="text-ui-sm" />
              ) : (
                <p className="text-ui-sm text-muted-foreground">
                  {t("updater.releaseNotesEmpty")}
                </p>
              );
            })()}
          </div>
        </section>
      )}
    </div>
  );
}

// Pure dialog content tree shared between the mounted portal dialog and static-markup tests.
export function UpdateStatusDialogBody(props: UpdateStatusDialogBodyProps) {
  const { state, pendingInstallConfirmation, savingUnsaved = false } = props;
  const { t } = useTranslation();
  const packagingLabel = formatPackagingKindLabel(state.packagingKind, t);
  const viewModel = deriveUpdateDialogViewModel({
    state,
    pendingInstallConfirmation,
    savingUnsaved,
  });

  return (
    <>
      <UpdateDialogHeaderSection
        state={state}
        viewModel={viewModel}
        packagingLabel={packagingLabel}
      />

      {pendingInstallConfirmation ? (
        <UpdateDialogExitConfirmSection
          confirmation={pendingInstallConfirmation}
        />
      ) : viewModel.bodyMode === "settling" ? (
        <div
          data-testid="update-dialog-settling"
          className="flex items-center gap-2.5 rounded-xl border border-border-subtle bg-card px-4 py-3 text-ui-sm text-card-foreground"
        >
          <Spinner className="size-4 shrink-0" />
          <span>{t(viewModel.settlingStatusKey)}</span>
        </div>
      ) : (
        <UpdateDialogMainContent
          state={state}
          viewModel={viewModel}
          packagingLabel={packagingLabel}
          onReportUpdateError={props.onReportUpdateError}
        />
      )}

      <UpdateDialogFooter
        viewModel={viewModel}
        actionPending={props.actionPending}
        savingUnsaved={savingUnsaved}
        onClose={props.onClose}
        onCheckForUpdates={props.onCheckForUpdates}
        onDownloadUpdate={props.onDownloadUpdate}
        onRequestInstall={props.onRequestInstall}
        onConfirmInstall={props.onConfirmInstall}
        onSaveAllAndConfirmInstall={props.onSaveAllAndConfirmInstall}
        onDiscardAndConfirmInstall={props.onDiscardAndConfirmInstall}
        onCancelConfirmation={props.onCancelConfirmation}
        onReturnToEditing={props.onReturnToEditing}
        onOpenExternalUrl={props.onOpenExternalUrl}
      />
    </>
  );
}

// Store-connected desktop update modal mounted at the root shell level.
export function UpdateStatusDialog() {
  const state = useUpdaterStore((store) => store.state);
  const open = useUpdaterStore((store) => store.dialogOpen);
  const actionPending = useUpdaterStore((store) => store.actionPending);
  const savingUnsaved = useUpdaterStore((store) => store.savingUnsaved);
  const pendingInstallConfirmation = useUpdaterStore(
    (store) => store.pendingInstallConfirmation,
  );
  const setDialogOpen = useUpdaterStore((store) => store.setDialogOpen);
  const checkForUpdates = useUpdaterStore((store) => store.checkForUpdates);
  const downloadUpdate = useUpdaterStore((store) => store.downloadUpdate);
  const installUpdateAndRestart = useUpdaterStore(
    (store) => store.installUpdateAndRestart,
  );
  const saveAllAndInstallUpdate = useUpdaterStore(
    (store) => store.saveAllAndInstallUpdate,
  );
  const discardUnsavedAndInstallUpdate = useUpdaterStore(
    (store) => store.discardUnsavedAndInstallUpdate,
  );
  const clearPendingInstallConfirmation = useUpdaterStore(
    (store) => store.clearPendingInstallConfirmation,
  );
  const returnToEditing = useUpdaterStore((store) => store.returnToEditing);

  const viewModel = deriveUpdateDialogViewModel({
    state,
    pendingInstallConfirmation,
    savingUnsaved,
  });

  return (
    <Dialog open={open} onOpenChange={setDialogOpen}>
      <AppDialogContent
        showCloseButton={!viewModel.locked}
        className="sm:max-w-lg"
      >
        <UpdateStatusDialogBody
          state={state}
          actionPending={actionPending}
          savingUnsaved={savingUnsaved}
          pendingInstallConfirmation={pendingInstallConfirmation}
          onClose={() => setDialogOpen(false)}
          onCheckForUpdates={() => void checkForUpdates()}
          onDownloadUpdate={() => void downloadUpdate()}
          onRequestInstall={() => void installUpdateAndRestart(false)}
          onConfirmInstall={() => void installUpdateAndRestart(true)}
          onSaveAllAndConfirmInstall={() => void saveAllAndInstallUpdate()}
          onDiscardAndConfirmInstall={() =>
            void discardUnsavedAndInstallUpdate()
          }
          onCancelConfirmation={clearPendingInstallConfirmation}
          onReturnToEditing={returnToEditing}
          onOpenExternalUrl={(url) => void openExternalUrl(url)}
          onReportUpdateError={() =>
            openBugReport({
              area: "Auto-Updater & Diagnostics",
              errorId: state.errorId,
            })
          }
        />
      </AppDialogContent>
    </Dialog>
  );
}
