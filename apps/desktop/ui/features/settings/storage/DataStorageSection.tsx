/**
 * Presents local storage metadata, direct settings.json access, portable settings export/import,
 * SQLite snapshot export/restore, external chat import, usage/credentials clearing, and local reset.
 */
import type { LocalStorageInfo } from "@pamu/contracts";
import {
  BarChart3,
  Download,
  FileCode2,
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
  EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
  LOCAL_MCP_STATE_QUERY_KEY,
  usageQueryKey,
  useNavigationStore,
  useSettingsStore,
  WORKSPACE_EXTENSIONS_QUERY_PREFIX,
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
import { SettingsImportConfirmDialog } from "./SettingsImportConfirmDialog";

export { DataStorageShutdownConfirmContent };

// Renders the localized success StatusAlert for a completed backup, settings, usage, or credentials action.
function DataStorageNoticeAlert({ notice }: { notice: DataStorageNotice }) {
  const { t } = useTranslation();
  const title =
    notice.kind === "restarting"
      ? t("dataStorage.restarting")
      : notice.kind === "exported"
        ? t("dataStorage.exported", {
            size: formatByteSize(notice.bytesWritten, { standard: "jedec" }),
          })
        : notice.kind === "settings_exported"
          ? t("dataStorage.settingsExported", {
              size: formatByteSize(notice.bytesWritten, { standard: "jedec" }),
            })
          : notice.kind === "settings_imported"
            ? notice.backupFile
              ? t("dataStorage.settingsImported", {
                  backup: notice.backupFile,
                })
              : t("dataStorage.settingsImportedNoBackup")
            : notice.kind === "usage_reset"
              ? t("dataStorage.usageResetDone")
              : notice.clearedSecretRefs > 0
                ? t("dataStorage.credentialsResetCleared", {
                    count: notice.clearedSecretRefs,
                  })
                : t("dataStorage.credentialsResetDone");
  return <StatusAlert tone="success" role="status" title={title} />;
}

// Renders portable settings transfer, database snapshots, and external chat import rows.
function BackupImportCard({
  state,
  searchQuery,
  onImportNativeSessions,
}: {
  state: DataStorageState;
  searchQuery: string;
  onImportNativeSessions?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard title={t("dataStorage.backupSectionTitle")}>
      <SettingsRow
        label={t("dataStorage.exportSettingsTitle")}
        description={t("dataStorage.exportSettingsDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("dataStorage.exportSettingsTitle"),
          "export settings",
          "settings.json",
          "json",
          "preferences",
          "portable",
          "导出设置",
          "配置文件",
        ])}
        control={
          <Button
            size="lg"
            variant="outline"
            disabled={state.busy}
            data-testid="export-settings-button"
            onClick={() => void state.exportSettings()}
          >
            <Download data-icon="inline-start" />
            {t("dataStorage.exportSettingsAction")}
          </Button>
        }
      />
      <SettingsRow
        label={t("dataStorage.importSettingsTitle")}
        description={t("dataStorage.importSettingsDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("dataStorage.importSettingsTitle"),
          "import settings",
          "settings.json",
          "json",
          "merge",
          "replace",
          "导入设置",
          "配置文件",
        ])}
        control={
          <Button
            size="lg"
            variant="outline"
            disabled={state.busy}
            data-testid="import-settings-button"
            onClick={() => void state.prepareImportSettings()}
          >
            <Upload data-icon="inline-start" />
            {t("dataStorage.importSettingsAction")}
          </Button>
        }
      />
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
  );
}

// Renders ascending-impact destructive cleanup and reset actions.
function CleanupResetCard({
  state,
  searchQuery,
}: {
  state: DataStorageState;
  searchQuery: string;
}) {
  const { t } = useTranslation();
  return (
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
  );
}

// Renders a flat O(1) read-only summary card for `<data_dir>`, `settings.json`, and `agent.sqlite3` size.
export function LocalStorageSummaryCard({
  storageInfo,
  busy,
  onOpenDataDir,
  onOpenSettingsFile,
  searchQuery = "",
}: {
  storageInfo: LocalStorageInfo;
  busy: boolean;
  onOpenDataDir: () => void;
  onOpenSettingsFile?: () => void;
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
  const settingsFileHighlighted = matchesSettingsRowSearch(searchQuery, [
    t("dataStorage.settingsFileTitle"),
    "settings.json",
    "settings file",
    "json",
    "editor",
    "设置文件",
    "配置文件",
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
      {onOpenSettingsFile && (
        <SettingsRow
          label={t("dataStorage.settingsFileTitle")}
          description={t("dataStorage.settingsFileDescription")}
          controlWidth="auto"
          highlighted={settingsFileHighlighted}
          control={
            <Button
              size="lg"
              variant="outline"
              disabled={busy}
              data-testid="open-settings-file-button"
              onClick={onOpenSettingsFile}
            >
              <FileCode2 data-icon="inline-start" />
              {t("dataStorage.openSettingsFileAction")}
            </Button>
          }
        />
      )}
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
  const [store] = useState(() => {
    const refreshSettingsAndIntegrations = async () => {
      await useSettingsStore.getState().reloadSettings();
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: LOCAL_MCP_STATE_QUERY_KEY,
        }),
        queryClient.invalidateQueries({
          queryKey: EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
        }),
        queryClient.invalidateQueries({
          queryKey: WORKSPACE_EXTENSIONS_QUERY_PREFIX,
        }),
      ]);
    };
    return createDataStorageStore({
      onSettingsImported: refreshSettingsAndIntegrations,
      onCredentialsReset: refreshSettingsAndIntegrations,
      onUsageReset: () =>
        queryClient.invalidateQueries({ queryKey: usageQueryKey() }),
    });
  });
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
  const importSettingsPending =
    state.pending?.kind === "import_settings" ? state.pending : null;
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
            onOpenSettingsFile={() => void state.openSettingsFile()}
          />
        )}

        <BackupImportCard
          state={state}
          searchQuery={settingsSearch}
          onImportNativeSessions={onImportNativeSessions}
        />
        <CleanupResetCard state={state} searchQuery={settingsSearch} />
      </div>

      <SettingsImportConfirmDialog
        open={importSettingsPending !== null}
        busy={state.busy}
        filePath={importSettingsPending?.filePath ?? null}
        mode={importSettingsPending?.mode ?? "merge"}
        preview={importSettingsPending?.preview ?? null}
        loadingPreview={importSettingsPending?.loadingPreview ?? false}
        errorText={errorText}
        onModeChange={(mode) => void state.setImportSettingsMode(mode)}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
      />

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
