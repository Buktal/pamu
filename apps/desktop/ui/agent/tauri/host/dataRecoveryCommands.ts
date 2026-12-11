/** Routes native snapshot, cold restore, and reset commands through the desktop transport. */
import type {
  DatabaseRestoreResult,
  DataExportResult,
  RuntimeExitSummary,
} from "@pamu/contracts";
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Native local-history actions available to the main window. */
export type DataRecoveryCommands = Pick<
  ShellTransport,
  | "getPendingExitSummary"
  | "exportDatabaseSnapshot"
  | "pickDatabaseSnapshot"
  | "restoreDatabaseSnapshot"
  | "resetLocalData"
>;

// Binds the data action commands to the shared IPC boundary.
export function createDataRecoveryCommands(
  bridge: TauriBridge,
): DataRecoveryCommands {
  const invoke = createBridgeInvoker(bridge);
  return {
    getPendingExitSummary: () =>
      invoke<RuntimeExitSummary>("shell_get_pending_exit_summary"),
    exportDatabaseSnapshot: () =>
      invoke<DataExportResult>("shell_export_database_snapshot"),
    pickDatabaseSnapshot: () =>
      invoke<string | null>("shell_pick_database_snapshot"),
    restoreDatabaseSnapshot: (request) =>
      invoke<DatabaseRestoreResult>("shell_restore_database_snapshot", {
        request,
      }),
    resetLocalData: async () => {
      await invoke("shell_reset_local_data");
    },
  };
}
