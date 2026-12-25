/** Presents external chat import, snapshot export, confirmed restore, credential vault reset, and owned local-history reset. */
import type { LocalStorageInfo } from "@pamu/contracts";
import { cn } from "cn";
import {
  Check,
  Copy,
  Download,
  FolderInput,
  FolderOpen,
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
  SettingsPageHeader,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { TaskConfirmationDialog } from "@/components/task-confirmation";
import { extractErrorMessage } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { formatByteSize } from "@/lib/format";
import { useNavigationStore, useSettingsStore } from "@/state";
import {
  createDataStorageStore,
  type DataStorageNotice,
  type DataStorageState,
} from "./dataStorageStore";

// Renders one compact settings row with its native data action.
function DataActionRow({
  title,
  description,
  highlighted = false,
  children,
}: {
  title: string;
  description: string;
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
        <h2 className="text-base font-medium text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

// Renders the localized success StatusAlert for a completed data or credential vault action.
function DataStorageNoticeAlert({ notice }: { notice: DataStorageNotice }) {
  const { t } = useTranslation();
  const title =
    notice.kind === "restarting"
      ? t("dataStorage.restarting")
      : notice.kind === "exported"
        ? t("dataStorage.exported", {
            size: formatByteSize(notice.bytesWritten, { standard: "jedec" }),
          })
        : notice.clearedSecretRefs > 0
          ? t("dataStorage.credentialsResetCleared", {
              count: notice.clearedSecretRefs,
            })
          : t("dataStorage.credentialsResetDone");
  return <StatusAlert tone="success" role="status" title={title} />;
}

// Renders a destructive-tinted confirmation checkbox box shared by reset confirmation modals.
function DestructiveAckBox({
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
      className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive-surface px-3 py-2.5 text-sm text-destructive-surface-foreground select-none"
    >
      <AppCheckbox
        id={id}
        checked={checked}
        disabled={disabled}
        data-testid={testId}
        onCheckedChange={(value) => onCheckedChange(Boolean(value))}
        className="mt-0.5"
      />
      <span>{label}</span>
    </label>
  );
}

// Renders external chat import and safe backup/restore actions separately from destructive resets.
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
    <div className="flex flex-col gap-4">
      <SettingsCard>
        {onImportNativeSessions && (
          <DataActionRow
            title={t("dataStorage.importExternalTitle")}
            description={t("dataStorage.importExternalDescription")}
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
          >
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
          </DataActionRow>
        )}
        <DataActionRow
          title={t("dataStorage.exportTitle")}
          description={t("dataStorage.exportDescription")}
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.exportTitle"),
            "export",
            "backup",
            "snapshot",
            "备份",
            "导出",
          ])}
        >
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
        </DataActionRow>
        <DataActionRow
          title={t("dataStorage.restoreTitle")}
          description={t("dataStorage.restoreDescription")}
          highlighted={matchesSettingsRowSearch(searchQuery, [
            t("dataStorage.restoreTitle"),
            "restore",
            "import",
            "backup",
            "恢复",
            "导入",
          ])}
        >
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
        </DataActionRow>
      </SettingsCard>

      <section className="flex flex-col gap-2">
        <h2 className="px-1 text-base font-medium text-destructive-surface-foreground">
          {t("dataStorage.dangerZoneTitle")}
        </h2>
        <SettingsCard className="border-destructive/30">
          <DataActionRow
            title={t("dataStorage.resetCredentialsTitle")}
            description={t("dataStorage.resetCredentialsDescription")}
            highlighted={matchesSettingsRowSearch(searchQuery, [
              t("dataStorage.resetCredentialsTitle"),
              "key",
              "keys",
              "credential",
              "secret",
              "密钥",
              "凭据",
            ])}
          >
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
          </DataActionRow>
          <DataActionRow
            title={t("dataStorage.resetTitle")}
            description={t("dataStorage.resetDescription")}
            highlighted={matchesSettingsRowSearch(searchQuery, [
              t("dataStorage.resetTitle"),
              "reset",
              "clear",
              "重置",
              "清除",
              "数据",
            ])}
          >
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
          </DataActionRow>
        </SettingsCard>
      </section>
    </div>
  );
}

// Renders a calm O(1) read-only summary card for `agent.sqlite3` size and `<data_dir>`.
export function LocalStorageSummaryCard({
  storageInfo,
  busy,
  highlighted = false,
  onOpenDataDir,
}: {
  storageInfo: LocalStorageInfo;
  busy: boolean;
  highlighted?: boolean;
  onOpenDataDir: () => void;
}) {
  const { t } = useTranslation();
  const [copied, copyPath] = useCopyFeedback();

  return (
    <SettingsCard testId="local-storage-summary-card">
      <div
        data-highlighted={highlighted ? "true" : undefined}
        className={cn(
          "flex flex-col gap-3 px-4 py-3 transition-colors",
          highlighted && "bg-selected",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2 className="text-base font-medium text-foreground">
              {t("dataStorage.storageSummaryTitle")}
            </h2>
            <p className="text-sm text-muted-foreground">
              {t("dataStorage.storageSummaryDescription")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {t("dataStorage.databaseSizeLabel")}
            </span>
            <span
              data-testid="local-storage-database-size"
              className="font-mono text-sm font-medium tabular-nums text-foreground"
            >
              {formatByteSize(storageInfo.databaseBytes, { standard: "jedec" })}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">
              {t("dataStorage.dataDirectoryLabel")}
            </span>
            <span
              title={storageInfo.dataDir}
              data-testid="local-storage-data-dir"
              className="truncate font-mono text-xs text-foreground"
            >
              {truncatePathMiddle(storageInfo.dataDir, 52)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="copy-data-dir-button"
              onClick={() => void copyPath(storageInfo.dataDir)}
            >
              {copied ? (
                <Check data-icon="inline-start" className="text-success" />
              ) : (
                <Copy data-icon="inline-start" />
              )}
              {copied
                ? t("dataStorage.pathCopied")
                : t("dataStorage.copyPathAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="open-data-dir-button"
              onClick={onOpenDataDir}
            >
              <FolderOpen data-icon="inline-start" />
              {t("dataStorage.openDataDirAction")}
            </Button>
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}

export interface DataStorageSectionProps {
  onImportNativeSessions?: () => void;
}

// Mounts the data settings page (external chat import, snapshots, and resets) and confirmation modals.
export function DataStorageSection({
  onImportNativeSessions,
}: DataStorageSectionProps) {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const [store] = useState(() =>
    createDataStorageStore({
      onCredentialsReset: () => useSettingsStore.getState().reloadSettings(),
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
  const errorText =
    state.error === null ? null : extractErrorMessage(state.error);

  return (
    <div data-testid="data-storage-section" className="flex flex-col gap-6">
      <SettingsPageHeader
        title={t("dataStorage.pageTitle")}
        description={t("dataStorage.pageDescription")}
      />

      {state.notice && <DataStorageNoticeAlert notice={state.notice} />}
      {errorText && state.pending === null && (
        <StatusAlert tone="destructive" role="alert" title={errorText} />
      )}

      {state.storageInfo && (
        <LocalStorageSummaryCard
          storageInfo={state.storageInfo}
          busy={state.busy}
          highlighted={matchesSettingsRowSearch(settingsSearch, [
            t("dataStorage.storageSummaryTitle"),
            t("dataStorage.databaseSizeLabel"),
            t("dataStorage.dataDirectoryLabel"),
            "database",
            "sqlite",
            "size",
            "folder",
            "数据库",
            "体积",
            "目录",
          ])}
          onOpenDataDir={() => void state.openDataDir()}
        />
      )}

      <DataStorageActions
        state={state}
        searchQuery={settingsSearch}
        onImportNativeSessions={onImportNativeSessions}
      />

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
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
        {shutdownPending?.kind === "restore" && (
          <p
            title={shutdownPending.snapshotPath}
            className="break-words [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground"
          >
            {truncatePathMiddle(shutdownPending.snapshotPath, 52)}
          </p>
        )}
        {resetting && (
          <DestructiveAckBox
            id="ack-reset-local-data"
            testId="ack-reset-local-data-checkbox"
            checked={ackChecked}
            disabled={state.busy}
            label={t("dataStorage.ackResetLocalData")}
            onCheckedChange={setAckChecked}
          />
        )}
      </TaskConfirmationDialog>

      <ConfirmDialog
        open={resettingCredentials}
        onOpenChange={(open) => {
          if (!open) state.cancel();
        }}
        locked={state.busy}
        busy={state.busy}
        tone="destructive"
        closeLabel={t("dataStorage.cancel")}
        contentTestId="reset-credentials-confirm-dialog"
        title={t("dataStorage.confirmResetCredentials")}
        description={t("dataStorage.resetCredentialsWarning")}
        footer={
          <>
            <Button
              size="default"
              variant="outline"
              disabled={state.busy}
              onClick={state.cancel}
            >
              {t("dataStorage.cancel")}
            </Button>
            <Button
              size="default"
              variant="destructive"
              disabled={state.busy || !ackChecked}
              data-testid="confirm-reset-credentials-vault-button"
              onClick={() => void state.confirm()}
            >
              {t("dataStorage.confirmResetCredentialsAction")}
            </Button>
          </>
        }
      >
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
        <DestructiveAckBox
          id="ack-reset-credentials"
          testId="ack-reset-credentials-checkbox"
          checked={ackChecked}
          disabled={state.busy}
          label={t("dataStorage.ackResetCredentials")}
          onCheckedChange={setAckChecked}
        />
      </ConfirmDialog>
    </div>
  );
}
