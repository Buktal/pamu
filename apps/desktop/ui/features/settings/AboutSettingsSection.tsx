/**
 * Renders the Settings -> About & Diagnostics section as one flat panel.
 * Displays a copyable version control, packaging kind, update status & retry, Linux `.deb` guidance,
 * release notes and feedback entries, the auto-check updates switch, and local log folder access.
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
  FolderOpen,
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
  SettingsPageHeader,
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
  updateState: DesktopUpdateState;
  actionPending: boolean;
  desktopHost: boolean;
  searchQuery?: string;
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
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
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

  const showPackagingBadge =
    !updateState.inAppUpdateSupported ||
    updateState.status === "error" ||
    (updateState.packagingKind !== "nsis" &&
      updateState.packagingKind !== "dmg" &&
      updateState.packagingKind !== "dev");

  return (
    <div className="flex flex-col gap-3 px-4 py-3">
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

// Renders one flat About row: label, one-line summary, and a right-aligned control.
function AboutRow({
  label,
  summary,
  summaryClassName,
  highlighted = false,
  children,
}: {
  label: string;
  summary: ReactNode;
  summaryClassName?: string;
  highlighted?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "flex flex-wrap items-center justify-between gap-4 px-4 py-3 transition-colors",
        highlighted && "bg-selected",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-base font-medium text-foreground">{label}</span>
        <span className={cn("text-sm text-muted-foreground", summaryClassName)}>
          {summary}
        </span>
      </div>
      {children}
    </div>
  );
}

// Renders Release Notes, Feedback, Auto-Check Updates, and log folder rows inside the About panel.
function AboutLinksAndPreferencesRows({
  hostInfo,
  autoCheckUpdates,
  searchQuery = "",
  onOpenExternalUrl,
  onReportBug,
  onToggleAutoCheckUpdates,
  onOpenLogDir,
}: Pick<
  AboutSettingsSectionViewProps,
  | "hostInfo"
  | "autoCheckUpdates"
  | "searchQuery"
  | "onOpenExternalUrl"
  | "onReportBug"
  | "onToggleAutoCheckUpdates"
  | "onOpenLogDir"
>) {
  const { t } = useTranslation();

  return (
    <>
      <AboutRow
        label={t("settings.releaseNotesLabel")}
        summary={t("settings.releaseNotesSummary")}
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.releaseNotesLabel"),
          "release",
          "changelog",
          "更新日志",
          "发行说明",
        ])}
      >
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
      </AboutRow>

      <AboutRow
        label={t("settings.feedbackLabel")}
        summary={t("settings.feedbackSummary")}
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.feedbackLabel"),
          "bug",
          "feedback",
          "反馈",
          "问题",
        ])}
      >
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
      </AboutRow>

      <AboutRow
        label={t("settings.autoCheckUpdatesLabel")}
        summary={t("settings.autoCheckUpdatesHint")}
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.autoCheckUpdatesLabel"),
          "update",
          "updates",
          "更新",
          "自动检查",
        ])}
      >
        <ToggleSwitch
          testId="about-auto-check-updates-switch"
          ariaLabel={t("settings.autoCheckUpdatesLabel")}
          checked={autoCheckUpdates}
          onCheckedChange={onToggleAutoCheckUpdates}
        />
      </AboutRow>

      <AboutRow
        label={t("settings.logDirLabel")}
        summary={
          <span title={hostInfo.logDir ?? undefined}>
            {hostInfo.logDir ?? t("settings.logDirUnavailable")}
          </span>
        }
        summaryClassName="truncate font-mono"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.logDirLabel"),
          "log",
          "logs",
          "diagnostic",
          "日志",
          "诊断",
        ])}
      >
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={!hostInfo.logDir}
          onClick={onOpenLogDir}
          className="shrink-0"
        >
          <FolderOpen data-icon="inline-start" />
          {t("settings.openLogDir")}
        </Button>
      </AboutRow>
    </>
  );
}

// Stateless Settings -> About view organized into one flat panel.
export function AboutSettingsSectionView(props: AboutSettingsSectionViewProps) {
  const { t } = useTranslation();

  return (
    <>
      <SettingsPageHeader
        title={t("settings.aboutTitle")}
        description={t("settings.aboutDescription")}
        actions={props.diagnosticActionsSlot}
      />

      <SettingsCard>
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
          hostInfo={props.hostInfo}
          autoCheckUpdates={props.autoCheckUpdates}
          searchQuery={props.searchQuery}
          onOpenExternalUrl={props.onOpenExternalUrl}
          onReportBug={props.onReportBug}
          onToggleAutoCheckUpdates={props.onToggleAutoCheckUpdates}
          onOpenLogDir={props.onOpenLogDir}
        />
      </SettingsCard>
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
      searchQuery={settingsSearch}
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
