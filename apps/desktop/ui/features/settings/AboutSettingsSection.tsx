/**
 * Renders the Settings -> About & Diagnostics section using grouped panels.
 * Displays a copyable version control, packaging kind, release notes and GitHub feedback entries,
 * auto-check updates switch, manual update check status & retry, Linux `.deb` download guidance,
 * and local log access.
 */

import {
  DEFAULT_RELEASES_PAGE_URL,
  type DesktopUpdateState,
  type HostInfo,
} from "@pamu/contracts";
import {
  ArrowDownToLine,
  Bug,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Info,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Spinner } from "@/components/ui/spinner";
import { VersionCopyButton } from "@/components/VersionCopyButton";
import {
  type AboutUpdateStatusSummaryModel,
  type AboutUpdateViewModel,
  deriveAboutUpdateViewModel,
  formatPackagingKindLabel,
  formatReleaseDate,
  UpdaterErrorBanner,
  useUpdaterStore,
} from "@/features/settings/updater";
import {
  PAMU_PRIVACY_DOC_URL,
  PAMU_THIRD_PARTY_NOTICES_URL,
} from "@/lib/feedbackLinks";
import { appToast, openBugReport, useSettingsStore } from "@/state";

export interface AboutSettingsSectionViewProps {
  hostInfo: HostInfo;
  autoCheckUpdates: boolean;
  updateState: DesktopUpdateState;
  actionPending: boolean;
  desktopHost: boolean;
  diagnosticActionsSlot?: ReactNode;
  onToggleAutoCheckUpdates: (enabled: boolean) => void;
  onCheckForUpdates: () => void;
  onOpenUpdateDialog: () => void;
  onOpenExternalUrl: (url: string) => void;
  onReportBug: () => void;
  onReportUpdateError: () => void;
  onOpenLogDir: () => void;
}

// Renders the inline status summary and contextual CTA for the current updater lifecycle state.
function AboutUpdateStatusSummary({
  summary,
  externalDownloadUrl,
  onOpenUpdateDialog,
  onOpenExternalUrl,
}: {
  summary: AboutUpdateStatusSummaryModel;
  externalDownloadUrl: string;
  onOpenUpdateDialog: () => void;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t, i18n } = useTranslation();

  if (summary.kind === "available") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge
          tone={summary.tone}
          className="inline-flex items-center gap-1"
        >
          <ArrowDownToLine className="size-3 shrink-0" />
          {t("updater.statusAvailable", { version: summary.version })}
        </StatusBadge>
        {summary.actionKind === "view_update" ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onOpenUpdateDialog}
          >
            {t("updater.viewUpdateAction")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onOpenExternalUrl(externalDownloadUrl)}
          >
            <ExternalLink data-icon="inline-start" />
            {t("updater.manualDownloadAction")}
          </Button>
        )}
      </div>
    );
  }

  if (summary.kind === "downloading") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-sm text-info-surface-foreground">
          <Spinner className="size-3.5" />
          <span className="tabular-nums">
            {summary.progressDetail
              ? t("updater.statusDownloadingProgress", {
                  version: summary.version,
                  progress: summary.progressDetail,
                })
              : t("updater.statusDownloading", { version: summary.version })}
          </span>
        </span>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onOpenUpdateDialog}
        >
          {t("updater.viewProgressAction")}
        </Button>
      </div>
    );
  }

  if (summary.kind === "downloaded") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={summary.tone}>
          {t("updater.statusDownloaded", { version: summary.version })}
        </StatusBadge>
        <Button
          type="button"
          variant="default"
          size="xs"
          onClick={onOpenUpdateDialog}
        >
          <RotateCcw data-icon="inline-start" />
          {t("updater.restartAndInstallAction")}
        </Button>
      </div>
    );
  }

  if (summary.kind === "checking") {
    return (
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <Spinner className="size-3.5" />
        <span>{t(summary.labelKey)}</span>
      </span>
    );
  }

  if (summary.kind === "up_to_date") {
    const checkedAtLabel = formatReleaseDate(summary.checkedAt, i18n.language);
    return (
      <span className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground">
        <CheckCircle2 className="size-3.5 shrink-0 text-success" />
        <span>
          {checkedAtLabel
            ? t("updater.statusUpToDateCheckedAt", { time: checkedAtLabel })
            : t("updater.statusUpToDate")}
        </span>
      </span>
    );
  }

  if (summary.kind === "settling") {
    return (
      <span className="inline-flex items-center gap-1.5 text-sm text-info-surface-foreground">
        <Spinner className="size-3.5" />
        <span>{t(summary.labelKey)}</span>
      </span>
    );
  }

  if (summary.kind === "error") return null;

  return (
    <span className="text-sm text-muted-foreground">{t(summary.labelKey)}</span>
  );
}

// Renders Linux `.deb` manual package guidance when in-app self-update is unsupported.
function AboutManualPackageGuidance({
  packagingLabel,
  downloadUrl,
  onOpenExternalUrl,
}: {
  packagingLabel: string;
  downloadUrl: string;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <StatusAlert
      tone="info"
      data-testid="about-deb-manual-guidance"
      icon={<Info />}
      title={t("updater.manualUpdateTitle", { packaging: packagingLabel })}
      description={t("updater.manualUpdateDescription")}
      action={
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => onOpenExternalUrl(downloadUrl)}
          className="shrink-0"
        >
          <ExternalLink data-icon="inline-start" />
          {t("updater.manualDownloadAction")}
        </Button>
      }
    />
  );
}

// Renders the manual update check / retry button inside the version header row.
function AboutCheckUpdatesButton({
  viewModel,
  onCheckForUpdates,
}: {
  viewModel: AboutUpdateViewModel;
  onCheckForUpdates: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="about-check-updates-button"
      disabled={viewModel.checkDisabled}
      onClick={onCheckForUpdates}
    >
      {viewModel.isChecking ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <RefreshCw data-icon="inline-start" />
      )}
      <span>{t(viewModel.checkButtonLabelKey)}</span>
    </Button>
  );
}

// Renders the version header row, manual update check button, error banner, and Linux `.deb` notice.
function AboutVersionAndUpdateRow({
  hostInfo,
  updateState,
  actionPending,
  desktopHost,
  onCheckForUpdates,
  onOpenUpdateDialog,
  onOpenExternalUrl,
  onReportUpdateError,
}: Pick<
  AboutSettingsSectionViewProps,
  | "hostInfo"
  | "updateState"
  | "actionPending"
  | "desktopHost"
  | "onCheckForUpdates"
  | "onOpenUpdateDialog"
  | "onOpenExternalUrl"
  | "onReportUpdateError"
>) {
  const { t } = useTranslation();
  const packagingLabel = formatPackagingKindLabel(updateState.packagingKind, t);
  const viewModel = deriveAboutUpdateViewModel({
    hostInfo,
    updateState,
    actionPending,
    desktopHost,
  });

  return (
    <div className="flex flex-col gap-3 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-medium text-foreground">
              {t("settings.versionLabel")}
            </span>
            <VersionCopyButton
              version={viewModel.displayVersion}
              testId="about-settings-copy-version-button"
            />
            <StatusBadge tone="neutral" className="font-normal">
              {packagingLabel}
            </StatusBadge>
          </div>
          <AboutUpdateStatusSummary
            summary={viewModel.statusSummary}
            externalDownloadUrl={viewModel.externalDownloadUrl}
            onOpenUpdateDialog={onOpenUpdateDialog}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        </div>

        <AboutCheckUpdatesButton
          viewModel={viewModel}
          onCheckForUpdates={onCheckForUpdates}
        />
      </div>

      <UpdaterErrorBanner
        state={updateState}
        testId="about-update-error"
        retryDisabled={viewModel.checkBusy}
        onRetry={
          viewModel.retryTarget === "dialog"
            ? onOpenUpdateDialog
            : onCheckForUpdates
        }
        onReportIssue={onReportUpdateError}
      />

      {viewModel.showManualPackageGuidance && (
        <AboutManualPackageGuidance
          packagingLabel={packagingLabel}
          downloadUrl={viewModel.externalDownloadUrl}
          onOpenExternalUrl={onOpenExternalUrl}
        />
      )}
    </div>
  );
}

// Renders Release Notes, GitHub Feedback, and Auto-Check Updates rows inside the About panel.
function AboutLinksAndPreferencesRows({
  autoCheckUpdates,
  onOpenExternalUrl,
  onReportBug,
  onToggleAutoCheckUpdates,
}: Pick<
  AboutSettingsSectionViewProps,
  | "autoCheckUpdates"
  | "onOpenExternalUrl"
  | "onReportBug"
  | "onToggleAutoCheckUpdates"
>) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-medium text-foreground">
            {t("settings.releaseNotesLabel")}
          </span>
          <span className="text-sm text-muted-foreground">
            {t("settings.releaseNotesSummary")}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenExternalUrl(DEFAULT_RELEASES_PAGE_URL)}
          className="shrink-0"
        >
          <ExternalLink data-icon="inline-start" />
          {t("settings.viewReleasesAction")}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-medium text-foreground">
            {t("settings.feedbackLabel")}
          </span>
          <span className="text-sm text-muted-foreground">
            {t("settings.feedbackSummary")}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="about-report-bug-button"
          onClick={onReportBug}
          className="shrink-0"
        >
          <Bug data-icon="inline-start" />
          {t("settings.reportBugAction")}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-medium text-foreground">
            {t("settings.autoCheckUpdatesLabel")}
          </span>
          <span className="text-sm text-muted-foreground">
            {t("settings.autoCheckUpdatesHint")}
          </span>
        </div>
        <ToggleSwitch
          testId="about-auto-check-updates-switch"
          ariaLabel={t("settings.autoCheckUpdatesLabel")}
          checked={autoCheckUpdates}
          onCheckedChange={onToggleAutoCheckUpdates}
        />
      </div>
    </>
  );
}

const COMPLIANCE_ROWS = [
  {
    labelKey: "settings.privacyLabel",
    summaryKey: "settings.privacySummary",
    actionKey: "settings.viewPrivacyAction",
    testId: "about-privacy-doc-button",
    url: PAMU_PRIVACY_DOC_URL,
  },
  {
    labelKey: "settings.thirdPartyLicensesLabel",
    summaryKey: "settings.thirdPartyLicensesSummary",
    actionKey: "settings.viewThirdPartyLicensesAction",
    testId: "about-third-party-licenses-button",
    url: PAMU_THIRD_PARTY_NOTICES_URL,
  },
] as const;

// Renders Privacy & Data Ownership and Third-Party Open-Source Notices rows inside the About panel.
function AboutComplianceRows({
  onOpenExternalUrl,
}: {
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
      {COMPLIANCE_ROWS.map((row) => (
        <div
          key={row.testId}
          className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-base font-medium text-foreground">
              {t(row.labelKey)}
            </span>
            <span className="text-sm text-muted-foreground">
              {t(row.summaryKey)}
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={row.testId}
            onClick={() => onOpenExternalUrl(row.url)}
            className="shrink-0"
          >
            <ExternalLink data-icon="inline-start" />
            {t(row.actionKey)}
          </Button>
        </div>
      ))}
    </div>
  );
}

// Stateless Settings -> About view organized into grouped panels.
export function AboutSettingsSectionView(props: AboutSettingsSectionViewProps) {
  const {
    hostInfo,
    autoCheckUpdates,
    diagnosticActionsSlot,
    onToggleAutoCheckUpdates,
    onOpenExternalUrl,
    onReportBug,
    onOpenLogDir,
  } = props;
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {t("settings.aboutTitle")}
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("settings.aboutDescription")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {diagnosticActionsSlot}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!hostInfo.logDir}
            onClick={onOpenLogDir}
          >
            <FolderOpen data-icon="inline-start" />
            {t("settings.openLogDir")}
          </Button>
        </div>
      </div>

      <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <AboutVersionAndUpdateRow
          hostInfo={props.hostInfo}
          updateState={props.updateState}
          actionPending={props.actionPending}
          desktopHost={props.desktopHost}
          onCheckForUpdates={props.onCheckForUpdates}
          onOpenUpdateDialog={props.onOpenUpdateDialog}
          onOpenExternalUrl={props.onOpenExternalUrl}
          onReportUpdateError={props.onReportUpdateError}
        />

        <AboutLinksAndPreferencesRows
          autoCheckUpdates={autoCheckUpdates}
          onOpenExternalUrl={onOpenExternalUrl}
          onReportBug={onReportBug}
          onToggleAutoCheckUpdates={onToggleAutoCheckUpdates}
        />
      </div>

      <AboutComplianceRows onOpenExternalUrl={onOpenExternalUrl} />

      <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <div className="flex flex-col gap-1 px-5 py-4">
          <span className="text-base font-medium text-foreground">
            {t("settings.logDirLabel")}
          </span>
          <span
            title={hostInfo.logDir ?? undefined}
            className="truncate font-mono text-sm text-muted-foreground"
          >
            {hostInfo.logDir ?? t("settings.logDirUnavailable")}
          </span>
        </div>
      </div>
    </>
  );
}

// Store-connected Settings -> About section mounted inside SettingsView.
export function AboutSettingsSection({
  diagnosticActionsSlot,
}: {
  diagnosticActionsSlot?: ReactNode;
}) {
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const autoCheckUpdates = useSettingsStore(
    (state) => state.settings.autoCheckUpdates,
  );
  const setAutoCheckUpdates = useSettingsStore(
    (state) => state.setAutoCheckUpdates,
  );
  const openLogDir = useSettingsStore((state) => state.openLogDir);
  const updateState = useUpdaterStore((state) => state.state);
  const actionPending = useUpdaterStore((state) => state.actionPending);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const setDialogOpen = useUpdaterStore((state) => state.setDialogOpen);

  return (
    <AboutSettingsSectionView
      hostInfo={hostInfo}
      autoCheckUpdates={autoCheckUpdates}
      updateState={updateState}
      actionPending={actionPending}
      desktopHost={isDesktopHost()}
      diagnosticActionsSlot={diagnosticActionsSlot}
      onToggleAutoCheckUpdates={(enabled) => void setAutoCheckUpdates(enabled)}
      onCheckForUpdates={() => void checkForUpdates()}
      onOpenUpdateDialog={() => setDialogOpen(true)}
      onOpenExternalUrl={(url) =>
        void openExternalUrl(url).catch((error) => {
          appToast.errorFromUnknown(error, "errors.openDocsFailed");
        })
      }
      onReportBug={() => openBugReport()}
      onReportUpdateError={() =>
        openBugReport({
          area: "Auto-Updater & Diagnostics",
          errorId: updateState.errorId,
        })
      }
      onOpenLogDir={() => void openLogDir()}
    />
  );
}
