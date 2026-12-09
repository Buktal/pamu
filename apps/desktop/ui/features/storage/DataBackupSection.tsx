/**
 * Settings -> Data & Backup workbench.
 * Provides SQLite snapshot management (manual backup, export `.sqlite3`, cold-replace restore, delete),
 * local storage breakdown across Pamu's six fixed buckets with whitelisted quick cleanup, and the
 * cross-platform reset / pre-uninstall cleanup wizard entry.
 */
import type {
  DatabaseBackupEntry,
  DatabaseBackupReason,
  DatabaseRestoreRequest,
  LocalStorageOverview,
  QuickCleanupTarget,
  RuntimeExitSummary,
  StorageBucketSummary,
  StorageDirectoryCategory,
} from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Database,
  Download,
  FolderOpen,
  HardDrive,
  History,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createDatabaseBackup,
  deleteDatabaseBackup,
  exportDatabaseSnapshot,
  getLocalStorageOverview,
  getPendingExitSummary,
  openUserDataDirectory,
  pickDatabaseSnapshot,
  restoreDatabaseSnapshot,
  runQuickCleanup,
} from "@/agent/shell";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { extractErrorMessage, type TranslationKey } from "@/i18n";
import { PreUninstallCleanupDialog } from "./PreUninstallCleanupDialog";
import {
  countPendingExitBarrierItems,
  formatSnapshotTimestamp,
  formatStorageBytes,
} from "./storageUtils";
import { STORAGE_QUOTA_QUERY_KEY } from "./useStorageQuota";

/** Shared React Query cache key for Settings -> Data & Backup overview. */
export const DATA_BACKUP_OVERVIEW_QUERY_KEY = [
  "local-storage-overview",
] as const;

// Maps a managed backup trigger reason to its localized badge label and semantic tone.
function backupReasonMeta(reason: DatabaseBackupReason): {
  labelKey: TranslationKey;
  tone: "info" | "warning" | "neutral";
} {
  switch (reason) {
    case "pre_migration":
      return { labelKey: "dataBackup.reasonPreMigration", tone: "info" };
    case "pre_restore":
      return { labelKey: "dataBackup.reasonPreRestore", tone: "warning" };
    default:
      return { labelKey: "dataBackup.reasonManual", tone: "neutral" };
  }
}

// Maps one fixed Pamu storage category to its localized title and optional quick cleanup target.
function storageBucketMeta(category: StorageDirectoryCategory): {
  labelKey: TranslationKey;
  cleanupTarget: QuickCleanupTarget | null;
  protectedReadOnly: boolean;
} {
  switch (category) {
    case "database":
      return {
        labelKey: "dataBackup.bucketDatabase",
        cleanupTarget: null,
        protectedReadOnly: false,
      };
    case "backups":
      return {
        labelKey: "dataBackup.bucketBackups",
        cleanupTarget: "old_backups",
        protectedReadOnly: false,
      };
    case "logs":
      return {
        labelKey: "dataBackup.bucketLogs",
        cleanupTarget: "old_logs",
        protectedReadOnly: false,
      };
    case "cache":
      return {
        labelKey: "dataBackup.bucketCache",
        cleanupTarget: "cache",
        protectedReadOnly: false,
      };
    case "settings_and_secrets":
      return {
        labelKey: "dataBackup.bucketSettings",
        cleanupTarget: null,
        protectedReadOnly: false,
      };
    case "managed_worktrees":
      return {
        labelKey: "dataBackup.bucketWorktrees",
        cleanupTarget: null,
        protectedReadOnly: true,
      };
  }
}

// Renders one managed snapshot row with metadata badges plus Restore and Delete actions.
function BackupSnapshotRow({
  entry,
  busy,
  onRestore,
  onDelete,
}: {
  entry: DatabaseBackupEntry;
  busy: boolean;
  onRestore: (entry: DatabaseBackupEntry) => void;
  onDelete: (entry: DatabaseBackupEntry) => void;
}) {
  const { t } = useTranslation();
  const reason = backupReasonMeta(entry.reason);

  return (
    <div
      data-testid={`backup-row-${entry.filename}`}
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-mono text-ui-control font-medium text-foreground">
            {entry.filename}
          </span>
          <StatusBadge tone={reason.tone} shape="pill">
            {t(reason.labelKey)}
          </StatusBadge>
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

      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={busy}
          data-testid={`backup-restore-${entry.filename}`}
          onClick={() => onRestore(entry)}
        >
          <History data-icon="inline-start" />
          {t("dataBackup.restoreButton")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy}
          data-testid={`backup-delete-${entry.filename}`}
          onClick={() => onDelete(entry)}
        >
          <Trash2 data-icon="inline-start" />
          {t("dataBackup.deleteButton")}
        </Button>
      </div>
    </div>
  );
}

// Renders one Pamu local storage bucket row with footprint and optional whitelisted quick cleanup button.
function StorageBucketRow({
  bucket,
  busy,
  onQuickClean,
}: {
  bucket: StorageBucketSummary;
  busy: boolean;
  onQuickClean: (target: QuickCleanupTarget) => void;
}) {
  const { t } = useTranslation();
  const meta = storageBucketMeta(bucket.category);
  const showCleanupButton = meta.cleanupTarget !== null && bucket.cleanable;

  return (
    <div
      data-testid={`storage-bucket-${bucket.category}`}
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-control font-medium text-foreground">
            {t(meta.labelKey)}
          </span>
          {meta.protectedReadOnly && (
            <StatusBadge
              tone="neutral"
              shape="pill"
              data-testid="bucket-protected-badge"
            >
              <ShieldCheck className="size-3" />
              {t("dataBackup.protectedBadge")}
            </StatusBadge>
          )}
        </div>
        <span className="truncate font-mono text-ui-xs text-subtle-foreground">
          {bucket.path}
        </span>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex flex-col items-end font-mono text-ui-xs tabular-nums">
          <span className="font-medium text-foreground">
            {formatStorageBytes(bucket.bytes)}
          </span>
          <span className="text-muted-foreground">
            {t("dataBackup.bucketFilesCount", { count: bucket.fileCount })}
          </span>
        </div>

        {showCleanupButton && meta.cleanupTarget && (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={busy}
            data-testid={`quick-clean-${meta.cleanupTarget}`}
            onClick={() =>
              onQuickClean(meta.cleanupTarget as QuickCleanupTarget)
            }
          >
            {meta.cleanupTarget === "old_backups"
              ? t("dataBackup.cleanOldBackupsAction")
              : t("dataBackup.cleanAction")}
          </Button>
        )}
      </div>
    </div>
  );
}

// Settings -> Data & Backup workbench combining snapshots, local storage breakdown, and cleanup wizard.
export function DataBackupSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<{
    label: string;
    request: DatabaseRestoreRequest;
    pendingExitSummary: RuntimeExitSummary | null;
  } | null>(null);
  const [pendingDelete, setPendingDelete] =
    useState<DatabaseBackupEntry | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);

  const overviewQuery = useQuery<LocalStorageOverview>({
    queryKey: DATA_BACKUP_OVERVIEW_QUERY_KEY,
    queryFn: getLocalStorageOverview,
    staleTime: 10_000,
  });

  const refreshAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: DATA_BACKUP_OVERVIEW_QUERY_KEY,
      }),
      queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY }),
    ]);
  };

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    setErrorText(null);
    try {
      await fn();
    } catch (error) {
      setErrorText(extractErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBackup = () =>
    void runAction(async () => {
      const entry = await createDatabaseBackup();
      await refreshAll();
      setNotice(
        t("dataBackup.backupCreatedNotice", {
          filename: entry.filename,
          size: formatStorageBytes(entry.sizeBytes),
        }),
      );
    });

  const handleExportSnapshot = () =>
    void runAction(async () => {
      const res = await exportDatabaseSnapshot();
      if (res.saved) {
        setNotice(
          t("dataBackup.snapshotExportedNotice", {
            size: formatStorageBytes(res.bytesWritten),
          }),
        );
      }
    });

  const openRestoreConfirm = async (
    label: string,
    request: DatabaseRestoreRequest,
  ) => {
    let pendingExitSummary: RuntimeExitSummary | null = null;
    try {
      pendingExitSummary = await getPendingExitSummary();
    } catch {
      pendingExitSummary = null;
    }
    setPendingRestore({ label, request, pendingExitSummary });
  };

  const handlePickExternalRestore = () =>
    void runAction(async () => {
      const chosen = await pickDatabaseSnapshot();
      if (chosen) {
        await openRestoreConfirm(chosen, {
          backupFilename: null,
          customPath: chosen,
        });
      }
    });

  const handleConfirmRestore = () => {
    if (!pendingRestore) return;
    const req = pendingRestore.request;
    void runAction(async () => {
      await restoreDatabaseSnapshot(req);
      setPendingRestore(null);
      setNotice(t("startupRecovery.restartingNotice"));
    });
  };

  const handleConfirmDelete = () => {
    if (!pendingDelete) return;
    const filename = pendingDelete.filename;
    void runAction(async () => {
      const freed = await deleteDatabaseBackup(filename);
      setPendingDelete(null);
      await refreshAll();
      setNotice(
        t("dataBackup.backupDeletedNotice", {
          size: formatStorageBytes(freed),
        }),
      );
    });
  };

  const handleQuickClean = (target: QuickCleanupTarget) =>
    void runAction(async () => {
      const res = await runQuickCleanup(target);
      await refreshAll();
      setNotice(
        t("dataBackup.cleanupDoneNotice", {
          count: res.removedItems,
          bytes: formatStorageBytes(res.freedBytes),
        }),
      );
    });

  const overview = overviewQuery.data ?? null;

  return (
    <div data-testid="data-backup-section" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
          {t("dataBackup.pageTitle")}
        </h1>
        <p className="text-ui-sm text-muted-foreground">
          {t("dataBackup.pageDescription")}
        </p>
      </div>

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

      {/* Section 1: Session database snapshots & export */}
      <section
        data-testid="data-backup-snapshots-card"
        className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-panel p-5"
      >
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Database className="size-4 text-muted-foreground" />
            <h2 className="text-ui-lg font-semibold text-foreground">
              {t("dataBackup.snapshotsTitle")}
            </h2>
          </div>
          <p className="text-ui-sm text-muted-foreground">
            {t("dataBackup.snapshotsDescription")}
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={busy}
            data-testid="create-database-backup-button"
            onClick={handleCreateBackup}
          >
            <Plus data-icon="inline-start" />
            {busy
              ? t("dataBackup.creatingBackup")
              : t("dataBackup.createBackupAction")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="export-database-snapshot-button"
            onClick={handleExportSnapshot}
          >
            <Download data-icon="inline-start" />
            {t("dataBackup.exportSnapshotAction")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="restore-external-snapshot-button"
            onClick={handlePickExternalRestore}
          >
            <Upload data-icon="inline-start" />
            {t("dataBackup.restoreFromFileAction")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="open-user-data-dir-button"
            onClick={() => void openUserDataDirectory()}
          >
            <FolderOpen data-icon="inline-start" />
            {t("dataBackup.openDataDirAction")}
          </Button>
        </div>

        {overview && overview.backups.length > 0 ? (
          <div className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-background">
            {overview.backups.map((entry) => (
              <BackupSnapshotRow
                key={entry.filename}
                entry={entry}
                busy={busy}
                onRestore={(selected) =>
                  void openRestoreConfirm(selected.filename, {
                    backupFilename: selected.filename,
                    customPath: null,
                  })
                }
                onDelete={setPendingDelete}
              />
            ))}
          </div>
        ) : (
          <p className="text-ui-sm text-muted-foreground">
            {t("dataBackup.noBackups")}
          </p>
        )}
      </section>

      {/* Section 2: Local storage breakdown & safe quick cleanup */}
      <section
        data-testid="data-backup-storage-card"
        className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-panel p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex items-center gap-2">
              <HardDrive className="size-4 text-muted-foreground" />
              <h2 className="text-ui-lg font-semibold text-foreground">
                {t("dataBackup.storageTitle")}
              </h2>
            </div>
            <p className="text-ui-sm text-muted-foreground">
              {t("dataBackup.storageDescription")}
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={overviewQuery.isFetching}
            onClick={() => void refreshAll()}
          >
            <RefreshCw data-icon="inline-start" />
            {t("dataBackup.refreshOverviewAction")}
          </Button>
        </div>

        {overview && (
          <>
            <div className="flex items-center justify-between rounded-lg border border-border-subtle bg-background px-4 py-2.5 text-ui-sm">
              <span className="text-muted-foreground">
                {t("dataBackup.availableDiskLabel")}
              </span>
              <span className="font-mono font-medium tabular-nums text-foreground">
                {overview.availableDiskBytes !== null
                  ? formatStorageBytes(overview.availableDiskBytes)
                  : t("dataBackup.availableDiskUnknown")}
              </span>
            </div>

            <div className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-background">
              {overview.buckets.map((bucket) => (
                <StorageBucketRow
                  key={bucket.category}
                  bucket={bucket}
                  busy={busy}
                  onQuickClean={handleQuickClean}
                />
              ))}
            </div>
          </>
        )}
      </section>

      {/* Section 3: Cross-platform reset / pre-uninstall cleanup */}
      <section
        data-testid="data-backup-uninstall-card"
        className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border-subtle bg-panel p-5"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-ui-lg font-semibold text-foreground">
            {t("dataBackup.uninstallTitle")}
          </h2>
          <p className="text-ui-sm text-muted-foreground">
            {t("dataBackup.uninstallDescription")}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          data-testid="open-pre-uninstall-wizard-button"
          onClick={() => setWizardOpen(true)}
        >
          <Trash2 data-icon="inline-start" />
          {t("dataBackup.openCleanupWizardAction")}
        </Button>
      </section>

      <ConfirmDialog
        open={pendingRestore !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPendingRestore(null);
        }}
        locked={busy}
        busy={busy}
        tone="warning"
        title={t("dataBackup.confirmRestoreTitle")}
        description={t("dataBackup.confirmRestoreDescription")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setPendingRestore(null)}
            >
              {t("dataBackup.cancelAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="confirm-restore-snapshot-button"
              onClick={handleConfirmRestore}
            >
              {t("dataBackup.confirmRestoreAction")}
            </Button>
          </div>
        }
      >
        {pendingRestore && (
          <div className="flex flex-col gap-2">
            <p className="truncate font-mono text-ui-xs text-muted-foreground">
              {t("dataBackup.confirmRestoreTarget", {
                target: pendingRestore.label,
              })}
            </p>
            {countPendingExitBarrierItems(pendingRestore.pendingExitSummary) >
              0 && (
              <StatusAlert
                tone="warning"
                role="alert"
                data-testid="restore-pending-exit-warning"
                title={t("dataBackup.pendingWorkWarningTitle", {
                  count: countPendingExitBarrierItems(
                    pendingRestore.pendingExitSummary,
                  ),
                })}
                description={t("dataBackup.pendingWorkWarningBody")}
                className="rounded-xl px-3.5 py-2.5"
              />
            )}
          </div>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPendingDelete(null);
        }}
        locked={busy}
        busy={busy}
        tone="destructive"
        title={t("dataBackup.confirmDeleteTitle")}
        description={
          pendingDelete
            ? t("dataBackup.confirmDeleteDescription", {
                filename: pendingDelete.filename,
              })
            : ""
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setPendingDelete(null)}
            >
              {t("dataBackup.cancelAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              data-testid="confirm-delete-backup-button"
              onClick={handleConfirmDelete}
            >
              {t("dataBackup.confirmDeleteAction")}
            </Button>
          </div>
        }
      />

      <PreUninstallCleanupDialog
        open={wizardOpen}
        managedWorktreesPath={
          overview?.buckets.find((b) => b.category === "managed_worktrees")
            ?.path ?? null
        }
        onOpenChange={setWizardOpen}
      />
    </div>
  );
}
