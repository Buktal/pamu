/**
 * Presents local storage metadata, SQLite snapshot export/restore, external chat import,
 * usage statistics clearing, saved credentials clearing, and local-data reset with confirmations.
 */
import type { LocalStorageInfo } from "@pamu/contracts";
import {
  BarChart3,
  Download,
  FolderInput,
  KeyRound,
  RotateCcw,
  Upload,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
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
import { usageQueryKey, useNavigationStore, useSettingsStore } from "@/state";
import {
  createDataStorageStore,
  type DataStorageNotice,
  type DataStorageState,
} from "./dataStorageStore";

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

// Renders an inline destructive acknowledgement checkbox directly on the modal surface.
function DestructiveAckCheckbox({
  id,
  testId,
  checked,
  disabled,
  label,
  onCheckedChange,
}: {
  id: string;
  testId: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start gap-2.5 pt-0.5 text-sm text-foreground select-none"
    >
      <AppCheckbox
        id={id}
        checked={checked}
        disabled={disabled}
        data-testid={testId}
        onCheckedChange={(value) => onCheckedChange(Boolean(value))}
        className="mt-0.5 data-checked:border-destructive-solid data-checked:bg-destructive-solid"
      />
      <span>{label}</span>
    </label>
  );
}

// Renders the modal body details (error alert, full snapshot path block, or inline reset checkbox) for restore/reset confirmations.
export function DataStorageShutdownConfirmContent({
  kind,
  snapshotPath,
  errorText,
  ackChecked,
  busy,
  onAckCheckedChange,
}: {
  kind: "restore" | "reset";
  snapshotPath?: string;
  errorText: string | null;
  ackChecked: boolean;
  busy: boolean;
  onAckCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      {errorText && (
        <StatusAlert tone="destructive" role="alert" title={errorText} />
      )}
      {kind === "restore" && snapshotPath && (
        <div
          data-testid="restore-snapshot-path"
          className="max-h-24 overflow-auto rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5 font-mono text-sm break-words [overflow-wrap:anywhere] text-foreground select-all"
        >
          {snapshotPath}
        </div>
      )}
      {kind === "reset" && (
        <DestructiveAckCheckbox
          id="ack-reset-local-data"
          testId="ack-reset-local-data-checkbox"
          checked={ackChecked}
          disabled={busy}
          label={t("dataStorage.ackResetLocalData")}
          onCheckedChange={onAckCheckedChange}
        />
      )}
    </div>
  );
}

// Renders safe backup/import and ascending-impact cleanup/reset cards separately.
function DataStorageActions({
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

// Renders a destructive ConfirmDialog with shared Cancel/Confirm footer buttons and inline error banner.
function DestructiveConfirmDialog({
  open,
  busy,
  title,
  description,
  contentTestId,
  cancelLabel,
  confirmLabel,
  confirmTestId,
  confirmDisabled = false,
  errorText,
  onCancel,
  onConfirm,
  children,
}: {
  open: boolean;
  busy: boolean;
  title: string;
  description: string;
  contentTestId: string;
  cancelLabel: string;
  confirmLabel: string;
  confirmTestId: string;
  confirmDisabled?: boolean;
  errorText: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  children?: ReactNode;
}) {
  const bodyContent =
    errorText || children ? (
      <div className="flex flex-col gap-3">
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
        {children}
      </div>
    ) : undefined;

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
      locked={busy}
      busy={busy}
      tone="destructive"
      closeLabel={cancelLabel}
      contentTestId={contentTestId}
      title={title}
      description={description}
      footer={
        <>
          <Button
            size="default"
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            size="default"
            variant="destructive"
            disabled={busy || confirmDisabled}
            data-testid={confirmTestId}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {bodyContent}
    </ConfirmDialog>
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
          onImportNativeSessions={onImportNativeSessions}
        />
      </div>

      <TaskConfirmationDialog
        open={shutdownPending !== null}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
        summary={shutdownPending?.summary ?? null}
        busy={state.busy}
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
        title={t("dataStorage.confirmResetUsage")}
        description={t("dataStorage.resetUsageWarning")}
        contentTestId="reset-usage-confirm-dialog"
        cancelLabel={t("dataStorage.cancel")}
        confirmLabel={t("dataStorage.confirmResetUsageAction")}
        confirmTestId="confirm-reset-usage-stats-button"
        errorText={errorText}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
      />
    </div>
  );
}
