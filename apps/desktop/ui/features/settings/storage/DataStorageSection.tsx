/**
 * Presents local storage metadata, SQLite snapshot export/restore, external chat import,
 * usage statistics clearing, saved credentials clearing, and local-data reset with confirmations.
 */
import type { LocalStorageInfo } from "@pamu/contracts";
import {
  BarChart3,
  Download,
  FileArchive,
  FolderInput,
  KeyRound,
  RotateCcw,
  Upload,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/Button";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsDirectoryRow,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { TaskConfirmationDialog } from "@/components/task-confirmation";
import { extractErrorMessage } from "@/i18n";
import { formatByteSize } from "@/lib/format";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  usageQueryKey,
  useDialogStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  CleanupImpactSummary,
  DataStorageShutdownConfirmContent,
  DestructiveAckCheckbox,
  DestructiveConfirmDialog,
} from "./CleanupConfirmDialogs";
import {
  createDataStorageStore,
  type DataStorageNotice,
  type DataStorageState,
} from "./dataStorageStore";

export { DataStorageShutdownConfirmContent };

// Renders the localized success StatusAlert for a completed backup, usage, or credentials action.
function DataStorageNoticeAlert({ notice }: { notice: DataStorageNotice }) {
  const { t } = useTranslation();
  const title =
    notice.kind === "restarting"
      ? t("dataStorage.restarting")
      : notice.kind === "exported"
        ? t("dataStorage.exported", {
            size: formatByteSize(notice.bytesWritten, { standard: "jedec" }),
          })
        : notice.kind === "usage_reset"
          ? t("dataStorage.usageResetDone")
          : notice.clearedSecretRefs > 0
            ? t("dataStorage.credentialsResetCleared", {
                count: notice.clearedSecretRefs,
              })
            : t("dataStorage.credentialsResetDone");
  return <StatusAlert tone="success" role="status" title={title} />;
}

// Renders offline diagnostic bundle export and local log directory controls inside Data & backup.
function DiagnosticsAndLogsCard({
  searchQuery = "",
  onExportDiagnosticBundle,
  onOpenLogDir,
  logDir,
}: {
  searchQuery?: string;
  onExportDiagnosticBundle: () => void;
  onOpenLogDir: () => void;
  logDir: string | null;
}) {
  const { t } = useTranslation();

  return (
    <SettingsCard
      title={t("settings.aboutDiagnosticsSectionTitle")}
      testId="diagnostics-and-logs-card"
    >
      <SettingsRow
        label={t("settings.diagnosticBundleLabel")}
        description={t("settings.diagnosticBundleDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("settings.diagnosticBundleLabel"),
          "diagnostic",
          "diagnostics",
          "bundle",
          "export",
          "诊断",
          "诊断包",
          "导出",
        ])}
        control={
          <Button
            type="button"
            variant="outline"
            size="lg"
            data-testid="export-diagnostic-bundle-button"
            onClick={onExportDiagnosticBundle}
          >
            <FileArchive data-icon="inline-start" />
            {t("settings.exportDiagnosticBundle")}
          </Button>
        }
      />
      <SettingsDirectoryRow
        label={t("settings.logDirLabel")}
        path={logDir}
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
        pathTestId="log-dir-path"
        copyButtonTestId="copy-log-dir-button"
        openButtonTestId="open-log-dir-button"
      />
    </SettingsCard>
  );
}

// Renders safe backup/import, diagnostics & logs, and ascending-impact cleanup/reset cards separately.
function DataStorageActions({
  state,
  searchQuery,
  logDir,
  onImportNativeSessions,
  onExportDiagnosticBundle,
  onOpenLogDir,
}: {
  state: DataStorageState;
  searchQuery: string;
  logDir: string | null;
  onImportNativeSessions?: () => void;
  onExportDiagnosticBundle: () => void;
  onOpenLogDir: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <SettingsCard title={t("dataStorage.backupSectionTitle")}>
        <SettingsRow
          label={t("dataStorage.exportTitle")}
          description={t("dataStorage.exportDescription")}
          controlWidth="auto"
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.exportTitle"),
            "export",
            "backup",
            "snapshot",
            "备份",
            "导出",
            "快照",
          ])}
          control={
            <Button
              size="lg"
              variant="outline"
              disabled={state.busy}
              data-testid="export-database-snapshot-button"
              onClick={() => void state.exportSnapshot()}
            >
              <Download data-icon="inline-start" />
              {t("dataStorage.exportAction")}
            </Button>
          }
        />
        <SettingsRow
          label={t("dataStorage.restoreTitle")}
          description={t("dataStorage.restoreDescription")}
          controlWidth="auto"
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.restoreTitle"),
            "restore",
            "backup",
            "snapshot",
            "恢复",
            "快照",
          ])}
          control={
            <Button
              size="lg"
              variant="outline"
              disabled={state.busy}
              data-testid="restore-database-snapshot-button"
              onClick={() => void state.prepareRestore()}
            >
              <Upload data-icon="inline-start" />
              {t("dataStorage.restoreAction")}
            </Button>
          }
        />
        {onImportNativeSessions && (
          <SettingsRow
            label={t("dataStorage.importExternalTitle")}
            description={t("dataStorage.importExternalDescription")}
            controlWidth="auto"
            highlighted={matchesSettingsRowSearch(searchQuery, [
              t("dataStorage.importExternalTitle"),
              "import",
              "external",
              "claude",
              "codex",
              "opencode",
              "pi",
              "acp",
              "local",
              "导入",
              "外部对话",
            ])}
            control={
              <Button
                size="lg"
                variant="outline"
                disabled={state.busy}
                data-testid="import-native-sessions-button"
                onClick={onImportNativeSessions}
              >
                <FolderInput data-icon="inline-start" />
                {t("dataStorage.importExternalAction")}
              </Button>
            }
          />
        )}
      </SettingsCard>

      <DiagnosticsAndLogsCard
        searchQuery={searchQuery}
        logDir={logDir}
        onExportDiagnosticBundle={onExportDiagnosticBundle}
        onOpenLogDir={onOpenLogDir}
      />

      <SettingsCard
        title={t("dataStorage.cleanupSectionTitle")}
        tone="destructive"
      >
        <SettingsRow
          label={t("dataStorage.resetUsageTitle")}
          description={t("dataStorage.resetUsageDescription")}
          controlWidth="auto"
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.resetUsageTitle"),
            "usage",
            "stats",
            "token",
            "clear",
            "reset",
            "用量",
            "统计",
            "清除",
            "重置",
          ])}
          control={
            <Button
              size="lg"
              variant="destructive-outline"
              disabled={state.busy}
              data-testid="reset-usage-stats-button"
              onClick={() => state.prepareResetUsage()}
            >
              <BarChart3 data-icon="inline-start" />
              {t("dataStorage.resetUsageAction")}
            </Button>
          }
        />
        <SettingsRow
          label={t("dataStorage.resetCredentialsTitle")}
          description={t("dataStorage.resetCredentialsDescription")}
          controlWidth="auto"
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.resetCredentialsTitle"),
            "key",
            "keys",
            "credential",
            "credentials",
            "secret",
            "密钥",
            "凭据",
          ])}
          control={
            <Button
              size="lg"
              variant="destructive-outline"
              disabled={state.busy}
              data-testid="reset-credentials-vault-button"
              onClick={() => state.prepareResetCredentials()}
            >
              <KeyRound data-icon="inline-start" />
              {t("dataStorage.resetCredentialsAction")}
            </Button>
          }
        />
        <SettingsRow
          label={t("dataStorage.resetTitle")}
          description={t("dataStorage.resetDescription")}
          controlWidth="auto"
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.resetTitle"),
            "reset",
            "clear",
            "重置",
            "清除",
            "数据",
          ])}
          control={
            <Button
              size="lg"
              variant="destructive-outline"
              disabled={state.busy}
              data-testid="reset-local-data-button"
              onClick={() => void state.prepareReset()}
            >
              <RotateCcw data-icon="inline-start" />
              {t("dataStorage.resetAction")}
            </Button>
          }
        />
      </SettingsCard>
    </>
  );
}

// Renders a flat O(1) read-only summary card for `<data_dir>` and `agent.sqlite3` size.
export function LocalStorageSummaryCard({
  storageInfo,
  busy,
  onOpenDataDir,
  searchQuery = "",
}: {
  storageInfo: LocalStorageInfo;
  busy: boolean;
  onOpenDataDir: () => void;
  searchQuery?: string;
}) {
  const { t } = useTranslation();
  const dirHighlighted = matchesSettingsRowSearch(searchQuery, [
    t("dataStorage.dataDirectoryLabel"),
    "data directory",
    "folder",
    "path",
    "目录",
    "路径",
  ]);
  const dbHighlighted = matchesSettingsRowSearch(searchQuery, [
    t("dataStorage.databaseTitle"),
    "database",
    "sqlite",
    "size",
    "数据库",
    "体积",
  ]);

  return (
    <SettingsCard
      title={t("dataStorage.storageSectionTitle")}
      testId="local-storage-summary-card"
    >
      <SettingsDirectoryRow
        label={t("dataStorage.dataDirectoryLabel")}
        path={storageInfo.dataDir}
        copyLabel={t("dataStorage.copyPathAction")}
        copiedLabel={t("dataStorage.pathCopied")}
        openLabel={t("dataStorage.openDataDirAction")}
        disabled={busy}
        highlighted={dirHighlighted}
        onOpen={onOpenDataDir}
        pathTestId="local-storage-data-dir"
        copyButtonTestId="copy-data-dir-button"
        openButtonTestId="open-data-dir-button"
      />
      <SettingsRow
        label={t("dataStorage.databaseTitle")}
        description={t("dataStorage.databaseDescription")}
        controlWidth="auto"
        highlighted={dbHighlighted}
        control={
          <span
            data-testid="local-storage-database-size"
            className="shrink-0 font-mono text-sm font-medium tabular-nums text-foreground"
          >
            {formatByteSize(storageInfo.databaseBytes, { standard: "jedec" })}
          </span>
        }
      />
    </SettingsCard>
  );
}

export interface DataStorageSectionProps {
  onImportNativeSessions?: () => void;
}

// Mounts the Data & backup settings page (storage summary, backups, import, and cleanup resets).
export function DataStorageSection({
  onImportNativeSessions,
}: DataStorageSectionProps) {
  const { t } = useTranslation();
  const queryClient = useSafeQueryClient();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const logDir = useSettingsStore((state) => state.hostInfo.logDir);
  const openLogDir = useSettingsStore((state) => state.openLogDir);
  const setDiagnosticBundleOpen = useDialogStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const [store] = useState(() =>
    createDataStorageStore({
      onCredentialsReset: () => useSettingsStore.getState().reloadSettings(),
      onUsageReset: () =>
        queryClient.invalidateQueries({ queryKey: usageQueryKey() }),
    }),
  );
  const state = useStore(store);
  const [ackChecked, setAckChecked] = useState(false);
  const pendingKind = state.pending?.kind ?? null;
  useEffect(() => {
    void state.loadStorageInfo();
  }, [state.loadStorageInfo]);
  useEffect(() => {
    if (pendingKind !== null) {
      setAckChecked(false);
    }
  }, [pendingKind]);
  const shutdownPending =
    state.pending?.kind === "restore" || state.pending?.kind === "reset"
      ? state.pending
      : null;
  const resetting = shutdownPending?.kind === "reset";
  const resettingCredentials = state.pending?.kind === "reset_credentials";
  const resettingUsage = state.pending?.kind === "reset_usage";
  const errorText =
    state.error === null ? null : extractErrorMessage(state.error);

  return (
    <div data-testid="data-storage-section" className="flex flex-col gap-6">
      <SettingsPageHeader title={t("dataStorage.pageTitle")} />

      <div className="flex flex-col gap-4">
        {state.notice && <DataStorageNoticeAlert notice={state.notice} />}
        {errorText && state.pending === null && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}

        {state.storageInfo && (
          <LocalStorageSummaryCard
            storageInfo={state.storageInfo}
            busy={state.busy}
            searchQuery={settingsSearch}
            onOpenDataDir={() => void state.openDataDir()}
          />
        )}

        <DataStorageActions
          state={state}
          searchQuery={settingsSearch}
          logDir={logDir}
          onImportNativeSessions={onImportNativeSessions}
          onExportDiagnosticBundle={() => setDiagnosticBundleOpen(true)}
          onOpenLogDir={() => void openLogDir()}
        />
      </div>

      <TaskConfirmationDialog
        open={shutdownPending !== null}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
        summary={null}
        busy={state.busy}
        icon={resetting ? <RotateCcw /> : <Upload />}
        contentTestId={
          resetting
            ? "reset-local-data-confirm-dialog"
            : "restore-snapshot-confirm-dialog"
        }
        cancelLabel={t("dataStorage.cancel")}
        confirmLabel={t(
          resetting
            ? "dataStorage.confirmResetAction"
            : "dataStorage.confirmRestoreAction",
        )}
        confirmVariant={resetting ? "destructive" : "default"}
        confirmDisabled={resetting && !ackChecked}
        tone={resetting ? "destructive" : "warning"}
        title={t(
          resetting ? "dataStorage.confirmReset" : "dataStorage.confirmRestore",
        )}
        description={t(
          resetting ? "dataStorage.resetWarning" : "dataStorage.restoreWarning",
        )}
      >
        {shutdownPending && (
          <DataStorageShutdownConfirmContent
            kind={shutdownPending.kind}
            snapshotPath={
              shutdownPending.kind === "restore"
                ? shutdownPending.snapshotPath
                : undefined
            }
            summary={shutdownPending.summary}
            errorText={errorText}
            ackChecked={ackChecked}
            busy={state.busy}
            onAckCheckedChange={setAckChecked}
          />
        )}
      </TaskConfirmationDialog>

      <DestructiveConfirmDialog
        open={resettingCredentials}
        busy={state.busy}
        icon={<KeyRound />}
        title={t("dataStorage.confirmResetCredentials")}
        description={t("dataStorage.resetCredentialsWarning")}
        contentTestId="reset-credentials-confirm-dialog"
        cancelLabel={t("dataStorage.cancel")}
        confirmLabel={t("dataStorage.confirmResetCredentialsAction")}
        confirmTestId="confirm-reset-credentials-vault-button"
        confirmDisabled={!ackChecked}
        errorText={errorText}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
      >
        <CleanupImpactSummary
          testId="reset-credentials-impact-summary"
          removedLabel={t("dataStorage.impactClearedLabel")}
          removedItems={t("dataStorage.resetCredentialsImpactRemoved")}
          retainedLabel={t("dataStorage.impactRetainedLabel")}
          retainedItems={t("dataStorage.resetCredentialsImpactRetained")}
        />
        <DestructiveAckCheckbox
          id="ack-reset-credentials"
          testId="ack-reset-credentials-checkbox"
          checked={ackChecked}
          disabled={state.busy}
          label={t("dataStorage.ackResetCredentials")}
          onCheckedChange={setAckChecked}
        />
      </DestructiveConfirmDialog>

      <DestructiveConfirmDialog
        open={resettingUsage}
        busy={state.busy}
        icon={<BarChart3 />}
        title={t("dataStorage.confirmResetUsage")}
        description={t("dataStorage.resetUsageWarning")}
        contentTestId="reset-usage-confirm-dialog"
        cancelLabel={t("dataStorage.cancel")}
        confirmLabel={t("dataStorage.confirmResetUsageAction")}
        confirmTestId="confirm-reset-usage-stats-button"
        errorText={errorText}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
      >
        <CleanupImpactSummary
          testId="reset-usage-impact-summary"
          removedLabel={t("dataStorage.impactClearedLabel")}
          removedItems={t("dataStorage.resetUsageImpactRemoved")}
          retainedLabel={t("dataStorage.impactRetainedLabel")}
          retainedItems={t("dataStorage.resetUsageImpactRetained")}
        />
      </DestructiveConfirmDialog>
    </div>
  );
}
