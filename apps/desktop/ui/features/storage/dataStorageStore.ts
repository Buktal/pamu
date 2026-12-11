/** Owns one snapshot or reset action and its confirmation before native shutdown. */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { createStore } from "zustand/vanilla";
import {
  exportDatabaseSnapshot,
  getPendingExitSummary,
  pickDatabaseSnapshot,
  resetLocalData,
  restoreDatabaseSnapshot,
} from "@/agent/shell";

export type PendingDataAction =
  | { kind: "restore"; snapshotPath: string; summary: RuntimeExitSummary }
  | { kind: "reset"; summary: RuntimeExitSummary };

export interface DataStorageState {
  busy: boolean;
  pending: PendingDataAction | null;
  notice:
    | { kind: "exported"; bytesWritten: number }
    | { kind: "restarting" }
    | null;
  error: unknown;
  exportSnapshot: () => Promise<void>;
  prepareRestore: () => Promise<void>;
  prepareReset: () => Promise<void>;
  confirm: () => Promise<void>;
  cancel: () => void;
}

// Creates a page-owned action store with synchronous single-flight admission.
export function createDataStorageStore() {
  return createStore<DataStorageState>((set, get) => {
    const runAction = async (action: () => Promise<void>) => {
      if (get().busy) return;
      set({ busy: true, notice: null, error: null });
      try {
        await action();
      } catch (error) {
        set({ error });
      } finally {
        if (get().notice?.kind !== "restarting") set({ busy: false });
      }
    };

    return {
      busy: false,
      pending: null,
      notice: null,
      error: null,
      exportSnapshot: () =>
        runAction(async () => {
          const result = await exportDatabaseSnapshot();
          if (result.saved) {
            set({
              notice: { kind: "exported", bytesWritten: result.bytesWritten },
            });
          }
        }),
      prepareRestore: () =>
        runAction(async () => {
          const snapshotPath = await pickDatabaseSnapshot();
          if (snapshotPath === null) return;
          const summary = await getPendingExitSummary();
          set({ pending: { kind: "restore", snapshotPath, summary } });
        }),
      prepareReset: () =>
        runAction(async () => {
          const summary = await getPendingExitSummary();
          set({ pending: { kind: "reset", summary } });
        }),
      confirm: () => {
        const pending = get().pending;
        if (!pending) return Promise.resolve();
        return runAction(async () => {
          if (pending.kind === "restore") {
            await restoreDatabaseSnapshot({
              snapshotPath: pending.snapshotPath,
            });
          } else {
            await resetLocalData();
          }
          set({ pending: null, notice: { kind: "restarting" } });
        });
      },
      cancel: () => {
        if (!get().busy) set({ pending: null, error: null });
      },
    };
  });
}
