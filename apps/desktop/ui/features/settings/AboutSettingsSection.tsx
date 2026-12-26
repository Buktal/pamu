/**
 * Renders the Settings -> About page across three single-topic cards: Version & updates (version copy,
 * update checks, auto-check, auto-download/install, Linux `.deb` guidance), Diagnostics & logs (offline
 * diagnostic bundle export and local log directory row), and Support & feedback (release notes and issues).
 */

import {
  DEFAULT_RELEASES_PAGE_URL,
  type DesktopUpdateState,
  type HostInfo,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  ArrowDownToLine,
  Bug,
  CheckCircle2,
  ExternalLink,
  Info,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsDirectoryRow,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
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
  appToast,
  openBugReport,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

export interface AboutSettingsSectionViewProps {
  hostInfo: HostInfo;
  autoCheckUpdates: boolean;
  autoDownloadAndInstallUpdates: boolean;
  updateState: DesktopUpdateState;
  actionPending: boolean;
  desktopHost: boolean;
  searchQuery?: string;
  diagnosticActionsSlot?: ReactNode;
  onToggleAutoCheckUpdates: (enabled: boolean) => void;
  onToggleAutoDownloadAndInstallUpdates: (enabled: boolean) => void;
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
          <AppSpinner className="size-3.5" />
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
      <span className="inline-flex items-center gap-1.5 text-sm text-subtle-foreground">
        <AppSpinner className="size-3.5" />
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
        <AppSpinner className="size-3.5" />
        <span>{t(summary.labelKey)}</span>
      </span>
    );
  }

  if (summary.kind === "error") return null;

  return (
    <span className="text-sm text-subtle-foreground">
      {t(summary.labelKey)}
    </span>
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
      size="lg"
      data-testid="about-check-updates-button"
      disabled={viewModel.checkDisabled}
      onClick={onCheckForUpdates}
    >
      {viewModel.isChecking ? (
        <AppSpinner data-icon="inline-start" />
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
  searchQuery = "",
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
  | "searchQuery"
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

  const showPackagingBadge =
    updateState.status === "error" ||
    updateState.packagingKind === "deb" ||
    updateState.packagingKind === "appimage";
  const highlighted = matchesSettingsRowSearch(searchQuery, [
    t("settings.versionLabel"),
    "version",
    "update",
    "updates",
    "版本",
    "更新",
  ]);

  return (
    <div
      data-testid="about-version-row"
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "flex flex-col gap-3 px-4 py-3 transition-colors",
        highlighted && "bg-selected",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-medium text-foreground">
              {t("settings.versionLabel")}
            </span>
            <VersionCopyButton
              version={viewModel.displayVersion}
              testId="about-settings-copy-version-button"
            />
            {showPackagingBadge && (
              <StatusBadge tone="neutral" className="font-normal">
                {packagingLabel}
              </StatusBadge>
            )}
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

// Renders the auto-check updates preference row inside the version & updates card.
function AboutAutoCheckRow({
  autoCheckUpdates,
  searchQuery = "",
  onToggleAutoCheckUpdates,
}: Pick<
  AboutSettingsSectionViewProps,
  "autoCheckUpdates" | "searchQuery" | "onToggleAutoCheckUpdates"
>) {
  const { t } = useTranslation();

  return (
    <SettingsRow
      label={t("settings.autoCheckUpdatesLabel")}
      description={t("settings.autoCheckUpdatesHint")}
      controlWidth="auto"
      highlighted={matchesSettingsRowSearch(searchQuery, [
        t("settings.autoCheckUpdatesLabel"),
        "update",
        "updates",
        "更新",
        "自动检查",
      ])}
      control={
        <ToggleSwitch
          testId="about-auto-check-updates-switch"
          ariaLabel={t("settings.autoCheckUpdatesLabel")}
          checked={autoCheckUpdates}
          onCheckedChange={onToggleAutoCheckUpdates}
        />
      }
    />
  );
}

// Renders the opt-in automatic download and idle install preference row.
function AboutAutoDownloadRow({
  autoCheckUpdates,
  autoDownloadAndInstallUpdates,
  searchQuery = "",
  onToggleAutoDownloadAndInstallUpdates,
}: Pick<
  AboutSettingsSectionViewProps,
  | "autoCheckUpdates"
  | "autoDownloadAndInstallUpdates"
  | "searchQuery"
  | "onToggleAutoDownloadAndInstallUpdates"
>) {
  const { t } = useTranslation();

  return (
    <SettingsRow
      label={t("settings.autoDownloadUpdatesLabel")}
      description={t("settings.autoDownloadUpdatesHint")}
      controlWidth="auto"
      highlighted={matchesSettingsRowSearch(searchQuery, [
        t("settings.autoDownloadUpdatesLabel"),
        "update",
        "download",
        "install",
        "自动下载",
        "自动安装",
        "更新",
      ])}
      control={
        <ToggleSwitch
          testId="about-auto-download-updates-switch"
          ariaLabel={t("settings.autoDownloadUpdatesLabel")}
          checked={autoCheckUpdates && autoDownloadAndInstallUpdates}
          disabled={!autoCheckUpdates}
          onCheckedChange={onToggleAutoDownloadAndInstallUpdates}
        />
      }
    />
  );
}

// Renders the local log directory row inside the diagnostics card.
function AboutLogDirRow({
  hostInfo,
  searchQuery = "",
  onOpenLogDir,
}: Pick<
  AboutSettingsSectionViewProps,
  "hostInfo" | "searchQuery" | "onOpenLogDir"
>) {
  const { t } = useTranslation();

  return (
    <SettingsDirectoryRow
      label={t("settings.logDirLabel")}
      path={hostInfo.logDir}
      unavailableText={t("settings.logDirUnavailable")}
      copyLabel={t("settings.copyLogDirAction")}
      copiedLabel={t("settings.logDirCopied")}
      openLabel={t("settings.openLogDir")}
      highlighted={matchesSettingsRowSearch(searchQuery, [
        t("settings.logDirLabel"),
        "log",
        "logs",
        "folder",
        "directory",
        "日志",
        "日志目录",
        "目录",
      ])}
      onOpen={onOpenLogDir}
      pathTestId="about-log-dir-path"
      copyButtonTestId="about-copy-log-dir-button"
      openButtonTestId="about-open-log-dir-button"
    />
  );
}

// Renders release notes and feedback links inside the Support & feedback card.
function AboutLinksRows({
  searchQuery = "",
  onOpenExternalUrl,
  onReportBug,
}: Pick<
  AboutSettingsSectionViewProps,
  "searchQuery" | "onOpenExternalUrl" | "onReportBug"
>) {
  const { t } = useTranslation();

  return (
    <>
      <SettingsRow
        label={t("settings.releaseNotesLabel")}
        description={t("settings.releaseNotesSummary")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.releaseNotesLabel"),
          "release",
          "changelog",
          "更新日志",
          "发行说明",
          "版本说明",
        ])}
        control={
          <Button
            type="button"
            variant="outline"
            size="lg"
            onClick={() => onOpenExternalUrl(DEFAULT_RELEASES_PAGE_URL)}
            className="shrink-0"
          >
            <ExternalLink data-icon="inline-start" />
            {t("settings.viewReleasesAction")}
          </Button>
        }
      />

      <SettingsRow
        label={t("settings.feedbackLabel")}
        description={t("settings.feedbackSummary")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.feedbackLabel"),
          "bug",
          "feedback",
          "support",
          "支持",
          "反馈",
          "问题",
        ])}
        control={
          <Button
            type="button"
            variant="outline"
            size="lg"
            data-testid="about-report-bug-button"
            onClick={onReportBug}
            className="shrink-0"
          >
            <Bug data-icon="inline-start" />
            {t("settings.reportBugAction")}
          </Button>
        }
      />
    </>
  );
}

// Stateless Settings -> About view organized into single-topic cards: updates, diagnostics, and support.
export function AboutSettingsSectionView(props: AboutSettingsSectionViewProps) {
  const { t } = useTranslation();

  return (
    <>
      <SettingsPageHeader title={t("settings.aboutTitle")} />

      <div className="flex flex-col gap-4">
        <SettingsCard title={t("settings.aboutVersionSectionTitle")}>
          <AboutVersionAndUpdateRow
            hostInfo={props.hostInfo}
            updateState={props.updateState}
            actionPending={props.actionPending}
            desktopHost={props.desktopHost}
            searchQuery={props.searchQuery}
            onCheckForUpdates={props.onCheckForUpdates}
            onOpenUpdateDialog={props.onOpenUpdateDialog}
            onOpenExternalUrl={props.onOpenExternalUrl}
            onReportUpdateError={props.onReportUpdateError}
          />
          <AboutAutoCheckRow
            autoCheckUpdates={props.autoCheckUpdates}
            searchQuery={props.searchQuery}
            onToggleAutoCheckUpdates={props.onToggleAutoCheckUpdates}
          />
          <AboutAutoDownloadRow
            autoCheckUpdates={props.autoCheckUpdates}
            autoDownloadAndInstallUpdates={props.autoDownloadAndInstallUpdates}
            searchQuery={props.searchQuery}
            onToggleAutoDownloadAndInstallUpdates={
              props.onToggleAutoDownloadAndInstallUpdates
            }
          />
        </SettingsCard>

        <SettingsCard title={t("settings.aboutDiagnosticsSectionTitle")}>
          {props.diagnosticActionsSlot && (
            <SettingsRow
              label={t("settings.diagnosticBundleLabel")}
              description={t("settings.diagnosticBundleDescription")}
              controlWidth="auto"
              highlighted={matchesSettingsRowSearch(props.searchQuery ?? "", [
                t("settings.diagnosticBundleLabel"),
                "diagnostic",
                "bundle",
                "export",
                "诊断",
                "诊断包",
                "导出",
              ])}
              control={props.diagnosticActionsSlot}
            />
          )}
          <AboutLogDirRow
            hostInfo={props.hostInfo}
            searchQuery={props.searchQuery}
            onOpenLogDir={props.onOpenLogDir}
          />
        </SettingsCard>

        <SettingsCard title={t("settings.aboutSupportSectionTitle")}>
          <AboutLinksRows
            searchQuery={props.searchQuery}
            onOpenExternalUrl={props.onOpenExternalUrl}
            onReportBug={props.onReportBug}
          />
        </SettingsCard>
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
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const autoCheckUpdates = useSettingsStore(
    (state) => state.settings.autoCheckUpdates,
  );
  const autoDownloadAndInstallUpdates = useSettingsStore(
    (state) => state.settings.autoDownloadAndInstallUpdates,
  );
  const setAutoCheckUpdates = useSettingsStore(
    (state) => state.setAutoCheckUpdates,
  );
  const setAutoDownloadAndInstallUpdates = useSettingsStore(
    (state) => state.setAutoDownloadAndInstallUpdates,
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
      autoDownloadAndInstallUpdates={autoDownloadAndInstallUpdates}
      updateState={updateState}
      actionPending={actionPending}
      desktopHost={isDesktopHost()}
      searchQuery={settingsSearch}
      diagnosticActionsSlot={diagnosticActionsSlot}
      onToggleAutoCheckUpdates={(enabled) => void setAutoCheckUpdates(enabled)}
      onToggleAutoDownloadAndInstallUpdates={(enabled) =>
        void setAutoDownloadAndInstallUpdates(enabled)
      }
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
          errorId: updateState.errorId,
        })
      }
      onOpenLogDir={() => void openLogDir()}
    />
  );
}
