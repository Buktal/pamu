/**
 * Data recovery, backup, disk-full monitoring, and pre-uninstall cleanup command shard of the
 * Tauri desktop adapter host side. Maps Startup Recovery Mode and Settings -> Data & Backup onto
 * their Rust IPC commands and `DISK_FULL_EVENT` through the injectable `TauriBridge`.
 */
import {
  type DatabaseBackupEntry,
  type DatabaseRestoreResult,
  type DataExportResult,
  DISK_FULL_EVENT,
  type LocalStorageOverview,
  type PreUninstallCleanupResult,
  type QuarantineFreshStartResult,
  type QuickCleanupResult,
  type RuntimeDiskFullStatus,
  type RuntimeExitSummary,
  type StartupRecoveryState,
} from "@pamu/contracts";
import { isRuntimeDiskFullStatus } from "../../eventGuards";
import type { ShellTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Data recovery, backup management, disk-full status, and cleanup commands of the host seam. */
export type DataRecoveryCommands = Pick<
  ShellTransport,
  | "getStartupRecoveryState"
  | "getPendingExitSummary"
  | "openUserDataDirectory"
  | "getDiskFullStatus"
  | "retryDiskSpaceCheck"
  | "subscribeDiskFull"
  | "getLocalStorageOverview"
  | "createDatabaseBackup"
  | "exportDatabaseSnapshot"
  | "deleteDatabaseBackup"
  | "runQuickCleanup"
  | "pickDatabaseSnapshot"
  | "recoveryQuarantineAndFreshStart"
  | "restoreDatabaseSnapshot"
  | "runPreUninstallCleanup"
  | "recoveryRetryRestart"
>;

// Creates the data recovery and backup command shard bound to `bridge`.
export function createDataRecoveryCommands(
  bridge: TauriBridge,
): DataRecoveryCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Queries active Startup Recovery Mode payload, or null when booted normally.
    getStartupRecoveryState: () =>
      invoke<StartupRecoveryState | null>("shell_get_startup_recovery_state"),
    // Queries live active exit-barrier work before confirming database restore or cleanup.
    getPendingExitSummary: () =>
      invoke<RuntimeExitSummary>("shell_get_pending_exit_summary"),
    // Opens Pamu's OS user data directory in the native file manager.
    openUserDataDirectory: async () => {
      await invoke("shell_open_user_data_directory");
    },
    // Returns the latest runtime physical disk-full degradation status.
    getDiskFullStatus: () =>
      invoke<RuntimeDiskFullStatus>("shell_get_disk_full_status"),
    // Re-checks same-volume free disk space and clears disk-full degradation when space is safe.
    retryDiskSpaceCheck: () =>
      invoke<RuntimeDiskFullStatus>("shell_retry_disk_space_check"),
    // Subscribes to live runtime physical disk-full status changes (`pamu://disk-full-changed`).
    subscribeDiskFull: (onStatus) =>
      listenGuarded(bridge, DISK_FULL_EVENT, isRuntimeDiskFullStatus, onStatus),
    // Summarizes Pamu's six local storage buckets, available disk bytes, and managed snapshots.
    getLocalStorageOverview: () =>
      invoke<LocalStorageOverview>("shell_get_local_storage_overview"),
    // Creates a verified manual SQLite snapshot inside `<data_dir>/backups/`.
    createDatabaseBackup: () =>
      invoke<DatabaseBackupEntry>("shell_create_database_backup"),
    // Prompts for a save location and exports an atomic verified `.sqlite3` snapshot.
    exportDatabaseSnapshot: () =>
      invoke<DataExportResult>("shell_export_database_snapshot"),
    // Deletes one managed snapshot by filename and returns bytes reclaimed.
    deleteDatabaseBackup: (filename) =>
      invoke<number>("shell_delete_database_backup", { filename }),
    // Runs a whitelisted safe cleanup target (`cache`, `old_logs`, or `old_backups`).
    runQuickCleanup: (target) =>
      invoke<QuickCleanupResult>("shell_run_quick_cleanup", { target }),
    // Opens a native single-file dialog filtered for `.sqlite3` / `.db` snapshot files.
    pickDatabaseSnapshot: () =>
      invoke<string | null>("shell_pick_database_snapshot"),
    // Quarantines a damaged database in Startup Recovery Mode and restarts with a fresh store.
    recoveryQuarantineAndFreshStart: () =>
      invoke<QuarantineFreshStartResult>(
        "shell_recovery_quarantine_and_fresh_start",
      ),
    // Validates a snapshot, runs the Exit Barrier if live, cold-replaces SQLite, and restarts.
    restoreDatabaseSnapshot: (request) =>
      invoke<DatabaseRestoreResult>("shell_restore_database_snapshot", {
        request,
      }),
    // Runs Exit Barrier and cleans user-selected Pamu-owned local data without touching worktrees.
    runPreUninstallCleanup: (request) =>
      invoke<PreUninstallCleanupResult>("shell_run_pre_uninstall_cleanup", {
        request,
      }),
    // Releases single-instance lock and restarts Pamu cleanly from Startup Recovery Mode.
    recoveryRetryRestart: async () => {
      await invoke("shell_recovery_retry_restart");
    },
  };
}
