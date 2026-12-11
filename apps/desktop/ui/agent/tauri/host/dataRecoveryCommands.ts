/**
 * Data recovery, backup, and pre-uninstall cleanup command shard of the
 * Tauri desktop adapter host side. Maps Settings -> Data & Backup onto
 * their Rust IPC commands through the injectable `TauriBridge`.
 */
import type {
  DatabaseBackupEntry,
  DatabaseRestoreResult,
  DataExportResult,
  LocalStorageOverview,
  PreUninstallCleanupResult,
  QuickCleanupResult,
  RuntimeExitSummary,
} from "@pamu/contracts";
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Data recovery, backup management, and cleanup commands of the host seam. */
export type DataRecoveryCommands = Pick<
  ShellTransport,
  | "getPendingExitSummary"
  | "openUserDataDirectory"
  | "getLocalStorageOverview"
  | "createDatabaseBackup"
  | "exportDatabaseSnapshot"
  | "resetLocalData"
  | "deleteDatabaseBackup"
  | "runQuickCleanup"
  | "pickDatabaseSnapshot"
  | "restoreDatabaseSnapshot"
  | "runPreUninstallCleanup"
>;

// Creates the data recovery and backup command shard bound to `bridge`.
export function createDataRecoveryCommands(
  bridge: TauriBridge,
): DataRecoveryCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Queries live active exit-barrier work before confirming database restore or cleanup.
    getPendingExitSummary: () =>
      invoke<RuntimeExitSummary>("shell_get_pending_exit_summary"),
    // Opens Pamu's OS user data directory in the native file manager.
    openUserDataDirectory: async () => {
      await invoke("shell_open_user_data_directory");
    },
    // Summarizes Pamu's six local storage buckets, available disk bytes, and managed snapshots.
    getLocalStorageOverview: () =>
      invoke<LocalStorageOverview>("shell_get_local_storage_overview"),
    // Creates a verified manual SQLite snapshot inside `<data_dir>/backups/`.
    createDatabaseBackup: () =>
      invoke<DatabaseBackupEntry>("shell_create_database_backup"),
    // Prompts for a save location and exports an atomic verified `.sqlite3` snapshot.
    exportDatabaseSnapshot: () =>
      invoke<DataExportResult>("shell_export_database_snapshot"),
    // Runs the exit barrier, clears owned local history, and restarts the desktop host.
    resetLocalData: async () => {
      await invoke("shell_reset_local_data");
    },
    // Deletes one managed snapshot by filename and returns bytes reclaimed.
    deleteDatabaseBackup: (filename) =>
      invoke<number>("shell_delete_database_backup", { filename }),
    // Runs a whitelisted safe cleanup target (`cache`, `old_logs`, or `old_backups`).
    runQuickCleanup: (target) =>
      invoke<QuickCleanupResult>("shell_run_quick_cleanup", { target }),
    // Opens a native single-file dialog filtered for `.sqlite3` / `.db` snapshot files.
    pickDatabaseSnapshot: () =>
      invoke<string | null>("shell_pick_database_snapshot"),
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
  };
}
