/**
 * Read-only Startup Recovery Mode workbench displayed when Pamu cannot open or migrate SQLite at launch.
 * Classifies all five `StorageFailureKind` states: blocks writes on `higher_schema_version`, offers
 * quick cleanup for `disk_full`, one-click snapshot restore or quarantine for corrupt/failed migrations,
 * and always preserves offline diagnostics export and data directory inspection.
 */
import type {
  DatabaseBackupEntry,
  DatabaseRestoreRequest,
  QuickCleanupTarget,
  StartupRecoveryState,
} from "@pamu/contracts";
import {
  AlertOctagon,
  FileArchive,
  FolderOpen,
  HardDrive,
  History,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  confirmAppExit,
  getStartupRecoveryState,
  openUserDataDirectory,
  pickDatabaseSnapshot,
  recoveryQuarantineAndFreshStart,
  recoveryRetryRestart,
  restoreDatabaseSnapshot,
  runQuickCleanup,
} from "@/agent/shell";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { extractErrorMessage } from "@/i18n";
import { useDialogStore } from "@/state";
import { formatSnapshotTimestamp, formatStorageBytes } from "./storageUtils";

export interface StartupRecoveryViewProps {
  initialState: StartupRecoveryState;
  onOpenDiagnosticBundle?: () => void;
}

// Resolves localized title and description copy for each canonical `StorageFailureKind`.
function getFailureGuidance(
  state: StartupRecoveryState,
  t: (key: string, options?: Record<string, unknown>) => string,
): { title: string; description: string; tone: "destructive" | "warning" } {
  const { failure } = state;
  switch (failure.kind) {
    case "higher_schema_version":
      return {
        tone: "warning",
        title: t("startupRecovery.higherVersionTitle"),
        description:
          failure.foundVersion !== null
            ? t("startupRecovery.higherVersionDescription", {
                found: failure.foundVersion,
                supported: failure.supportedVersion,
              })
            : t("startupRecovery.higherVersionUnknownDescription"),
      };
    case "disk_full":
      return {
        tone: "destructive",
        title: t("startupRecovery.diskFullTitle"),
        description: t("startupRecovery.diskFullDescription"),
      };
    case "database_locked":
      return {
        tone: "warning",
        title: t("startupRecovery.databaseLockedTitle"),
        description: t("startupRecovery.databaseLockedDescription"),
      };
    default:
      return {
        tone: "destructive",
        title: t("startupRecovery.corruptOrMigrationTitle"),
        description: t("startupRecovery.corruptOrMigrationDescription"),
      };
  }
}

// Renders one managed snapshot row with a restore action inside Startup Recovery Mode.
function RecoveryBackupRow({
  entry,
  highlighted,
  disabled,
  onSelectRestore,
}: {
  entry: DatabaseBackupEntry;
  highlighted: boolean;
  disabled: boolean;
  onSelectRestore: (entry: DatabaseBackupEntry) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid={`recovery-backup-${entry.filename}`}
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-mono text-ui-control font-medium text-foreground">
            {entry.filename}
          </span>
          {highlighted && (
            <StatusBadge tone="info" shape="pill">
              {t("dataBackup.reasonPreMigration")}
            </StatusBadge>
          )}
          {entry.schemaVersion !== null && (
            <StatusBadge tone="neutral" shape="pill">
              {t("dataBackup.schemaVersionBadge", {
                version: entry.schemaVersion,
              })}
            </StatusBadge>
          )}
        </div>
        <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
          {formatStorageBytes(entry.sizeBytes)} ·{" "}
          {formatSnapshotTimestamp(entry.createdAtMs)}
        </span>
      </div>
      <Button
        type="button"
        size="sm"
        variant={highlighted ? "default" : "secondary"}
        disabled={disabled}
        data-testid={`recovery-restore-${entry.filename}`}
        onClick={() => onSelectRestore(entry)}
      >
        <History data-icon="inline-start" />
        {t("startupRecovery.restoreAction")}
      </Button>
    </div>
  );
}

// Full-screen Startup Recovery Mode view handling all five storage open failure categories safely.
export function StartupRecoveryView({
  initialState,
  onOpenDiagnosticBundle,
}: StartupRecoveryViewProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<StartupRecoveryState>(initialState);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<{
    label: string;
    request: DatabaseRestoreRequest;
  } | null>(null);
  const [quarantineOpen, setQuarantineOpen] = useState(false);

  const isHigherVersion = state.failure.kind === "higher_schema_version";
  const isDiskFull = state.failure.kind === "disk_full";
  const canRestoreOrQuarantine =
    !isHigherVersion &&
    (state.failure.kind === "corrupt_database" ||
      state.failure.kind === "migration_failed");
  const guidance = getFailureGuidance(state, t as never);

  const refreshState = async () => {
    const refreshed = await getStartupRecoveryState();
    if (refreshed) setState(refreshed);
  };

  const handleQuickCleanup = async (target: QuickCleanupTarget) => {
    setBusy(true);
    setErrorText(null);
    setNotice(null);
    try {
      const result = await runQuickCleanup(target);
      await refreshState();
      setNotice(
        t("startupRecovery.cleanupDoneNotice", {
          count: result.removedItems,
          bytes: formatStorageBytes(result.freedBytes),
        }),
      );
    } catch (error) {
      setErrorText(extractErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handlePickExternalSnapshot = async () => {
    setErrorText(null);
    try {
      const chosen = await pickDatabaseSnapshot();
      if (chosen) {
        setPendingRestore({
          label: chosen,
          request: { backupFilename: null, customPath: chosen },
        });
      }
    } catch (error) {
      setErrorText(extractErrorMessage(error));
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore) return;
    setBusy(true);
    setErrorText(null);
    try {
      await restoreDatabaseSnapshot(pendingRestore.request);
      setPendingRestore(null);
      setNotice(t("startupRecovery.restartingNotice"));
    } catch (error) {
      setPendingRestore(null);
      setErrorText(extractErrorMessage(error));
      setBusy(false);
    }
  };

  const handleConfirmQuarantine = async () => {
    setBusy(true);
    setErrorText(null);
    try {
      await recoveryQuarantineAndFreshStart();
      setQuarantineOpen(false);
      setNotice(t("startupRecovery.restartingNotice"));
    } catch (error) {
      setQuarantineOpen(false);
      setErrorText(extractErrorMessage(error));
      setBusy(false);
    }
  };

  const openDiagnostics =
    onOpenDiagnosticBundle ??
    (() => useDialogStore.getState().setDiagnosticBundleOpen(true));

  const spaceMeta =
    state.failure.availableBytes !== null &&
    state.failure.requiredBytes !== null
      ? t("startupRecovery.spaceMeta", {
          available: formatStorageBytes(state.failure.availableBytes),
          required: formatStorageBytes(state.failure.requiredBytes),
        })
      : state.failure.availableBytes !== null
        ? t("startupRecovery.availableOnlyMeta", {
            available: formatStorageBytes(state.failure.availableBytes),
          })
        : null;

  return (
    <div
      data-testid="startup-recovery-view"
      data-failure-kind={state.failure.kind}
      className="flex h-screen w-screen flex-col overflow-y-auto bg-background px-6 py-10 text-foreground"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <StatusBadge tone="destructive" shape="pill">
              {t("startupRecovery.badge")}
            </StatusBadge>
          </div>
          <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
            {t("startupRecovery.title")}
          </h1>
          <p className="text-ui-sm text-muted-foreground">
            {t("startupRecovery.subtitle")}
          </p>
        </div>

        <StatusAlert
          tone={guidance.tone}
          role="alert"
          icon={
            guidance.tone === "destructive" ? <AlertOctagon /> : <ShieldAlert />
          }
          title={guidance.title}
          description={
            <span className="flex flex-col gap-1">
              <span>{guidance.description}</span>
              <span className="text-ui-xs text-muted-foreground">
                {state.failure.summary}
              </span>
              {spaceMeta && (
                <span className="font-mono text-ui-xs tabular-nums">
                  {spaceMeta}
                </span>
              )}
            </span>
          }
          className="rounded-xl p-4"
        />

        {notice && (
          <StatusAlert
            tone="success"
            role="status"
            title={notice}
            className="rounded-xl px-4 py-3"
          />
        )}
        {errorText && (
          <StatusAlert
            tone="destructive"
            role="alert"
            title={errorText}
            className="rounded-xl px-4 py-3"
          />
        )}

        <section className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
            <span className="text-muted-foreground">
              {t("startupRecovery.errorIdLabel")}
            </span>
            <span
              data-testid="recovery-error-id"
              className="font-mono text-ui-xs text-foreground"
            >
              {state.errorId}
            </span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-ui-sm">
            <span className="shrink-0 text-muted-foreground">
              {t("startupRecovery.dataDirLabel")}
            </span>
            <span className="min-w-0 truncate font-mono text-ui-xs text-foreground">
              {state.dataDir}
            </span>
          </div>
        </section>

        {isDiskFull && (
          <section
            data-testid="recovery-disk-full-actions"
            className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4"
          >
            <div className="flex items-center gap-2 text-ui-control font-semibold">
              <HardDrive className="size-4 text-muted-foreground" />
              <h2>{t("startupRecovery.quickCleanupTitle")}</h2>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                data-testid="recovery-clean-cache"
                onClick={() => void handleQuickCleanup("cache")}
              >
                <Trash2 data-icon="inline-start" />
                {t("startupRecovery.cleanupCacheAction")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                data-testid="recovery-clean-logs"
                onClick={() => void handleQuickCleanup("old_logs")}
              >
                <Trash2 data-icon="inline-start" />
                {t("startupRecovery.cleanupLogsAction")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                data-testid="recovery-clean-backups"
                onClick={() => void handleQuickCleanup("old_backups")}
              >
                <Trash2 data-icon="inline-start" />
                {t("startupRecovery.cleanupOldBackupsAction")}
              </Button>
            </div>
          </section>
        )}

        {canRestoreOrQuarantine && (
          <section
            data-testid="recovery-restore-section"
            className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-ui-control font-semibold text-foreground">
                {t("startupRecovery.backupsTitle")}
              </h2>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid="recovery-pick-external"
                  onClick={() => void handlePickExternalSnapshot()}
                >
                  {t("startupRecovery.pickExternalAction")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  data-testid="recovery-quarantine-fresh"
                  onClick={() => setQuarantineOpen(true)}
                >
                  {t("startupRecovery.quarantineAction")}
                </Button>
              </div>
            </div>

            {state.failure.preMigrationBackup && (
              <p className="rounded-lg bg-info-surface px-3 py-2 text-ui-sm text-info-surface-foreground">
                {t("startupRecovery.preMigrationHint", {
                  filename: state.failure.preMigrationBackup,
                })}
              </p>
            )}

            {state.backups.length > 0 ? (
              <div className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-background">
                {state.backups.map((entry) => (
                  <RecoveryBackupRow
                    key={entry.filename}
                    entry={entry}
                    highlighted={
                      state.failure.preMigrationBackup === entry.filename
                    }
                    disabled={busy}
                    onSelectRestore={(selected) =>
                      setPendingRestore({
                        label: selected.filename,
                        request: {
                          backupFilename: selected.filename,
                          customPath: null,
                        },
                      })
                    }
                  />
                ))}
              </div>
            ) : (
              <p className="text-ui-sm text-muted-foreground">
                {t("startupRecovery.noBackupsHint")}
              </p>
            )}
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="recovery-open-data-dir"
              onClick={() => void openUserDataDirectory()}
            >
              <FolderOpen data-icon="inline-start" />
              {t("startupRecovery.openDataDirAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="recovery-export-diagnostics"
              onClick={openDiagnostics}
            >
              <FileArchive data-icon="inline-start" />
              {t("startupRecovery.exportDiagnosticsAction")}
            </Button>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="recovery-exit-app"
              onClick={() => void confirmAppExit()}
            >
              <LogOut data-icon="inline-start" />
              {t("startupRecovery.exitAppAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={busy}
              data-testid="recovery-retry-launch"
              onClick={() => void recoveryRetryRestart()}
            >
              <RefreshCw data-icon="inline-start" />
              {t("startupRecovery.retryLaunchAction")}
            </Button>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={pendingRestore !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPendingRestore(null);
        }}
        locked={busy}
        busy={busy}
        tone="warning"
        title={t("startupRecovery.confirmRestoreTitle")}
        description={t("startupRecovery.confirmRestoreDescription")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setPendingRestore(null)}
            >
              {t("startupRecovery.cancelAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="recovery-confirm-restore"
              onClick={() => void handleConfirmRestore()}
            >
              {t("startupRecovery.confirmRestoreAction")}
            </Button>
          </div>
        }
      >
        {pendingRestore && (
          <p className="truncate font-mono text-ui-xs text-muted-foreground">
            {pendingRestore.label}
          </p>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={quarantineOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setQuarantineOpen(false);
        }}
        locked={busy}
        busy={busy}
        tone="destructive"
        title={t("startupRecovery.confirmQuarantineTitle")}
        description={t("startupRecovery.confirmQuarantineDescription")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setQuarantineOpen(false)}
            >
              {t("startupRecovery.cancelAction")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              data-testid="recovery-confirm-quarantine"
              onClick={() => void handleConfirmQuarantine()}
            >
              {t("startupRecovery.confirmQuarantineAction")}
            </Button>
          </div>
        }
      />
    </div>
  );
}
