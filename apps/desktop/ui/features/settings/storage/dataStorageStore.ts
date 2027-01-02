/** Owns snapshot, credential vault reset, and local-history reset actions with confirmation. */
import type { LocalStorageInfo, RuntimeExitSummary } from "@pamu/contracts";
import { createStore } from "zustand/vanilla";
import {
  exportDatabaseSnapshot,
  getLocalStorageInfo,
  getPendingExitSummary,
  openLocalDataDir,
  pickDatabaseSnapshot,
  resetCredentialsVault,
  resetLocalData,
  restoreDatabaseSnapshot,
} from "@/agent/shell";
import { resetUsageStats } from "@/agent/usage";
import { useLifecycleStore } from "@/state";

export type PendingDataAction =
  | { kind: "restore"; snapshotPath: string; summary: RuntimeExitSummary }
  | { kind: "reset"; summary: RuntimeExitSummary }
  | { kind: "reset_credentials" }
  | { kind: "reset_usage" };

export type DataStorageNotice =
  | { kind: "exported"; bytesWritten: number }
  | { kind: "credentials_reset"; clearedSecretRefs: number }
  | { kind: "usage_reset" }
  | { kind: "restarting" };

export interface DataStorageState {
  busy: boolean;
  storageInfo: LocalStorageInfo | null;
  pending: PendingDataAction | null;
  notice: DataStorageNotice | null;
  error: unknown;
  loadStorageInfo: () => Promise<void>;
  openDataDir: () => Promise<void>;
  exportSnapshot: () => Promise<void>;
  prepareRestore: () => Promise<void>;
  prepareReset: () => Promise<void>;
  prepareResetCredentials: () => void;
  prepareResetUsage: () => void;
  confirm: () => Promise<void>;
  cancel: () => void;
}

export interface CreateDataStorageStoreOptions {
  onCredentialsReset?: () => Promise<void> | void;
  onUsageReset?: () => Promise<void> | void;
}

// Creates a page-owned action store with synchronous single-flight admission.
export function createDataStorageStore(
  options: CreateDataStorageStoreOptions = {},
) {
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
      storageInfo: null,
      pending: null,
      notice: null,
      error: null,
      loadStorageInfo: async () => {
        try {
          const storageInfo = await getLocalStorageInfo();
          set({ storageInfo });
        } catch {
          // Leave summary hidden when host metadata is unavailable.
        }
      },
      openDataDir: () =>
        runAction(async () => {
          await openLocalDataDir();
        }),
      exportSnapshot: () =>
        runAction(async () => {
          const result = await exportDatabaseSnapshot();
          if (result.saved) {
            set({
              notice: { kind: "exported", bytesWritten: result.bytesWritten },
            });
            try {
              const storageInfo = await getLocalStorageInfo();
              set({ storageInfo });
            } catch {
              // Keep the prior storage summary if refreshing size fails.
            }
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
      prepareResetCredentials: () => {
        if (get().busy) return;
        set({
          pending: { kind: "reset_credentials" },
          notice: null,
          error: null,
        });
      },
      prepareResetUsage: () => {
        if (get().busy) return;
        set({
          pending: { kind: "reset_usage" },
          notice: null,
          error: null,
        });
      },
      confirm: () => {
        const pending = get().pending;
        if (!pending) return Promise.resolve();
        return runAction(async () => {
          if (pending.kind === "reset_credentials") {
            const result = await resetCredentialsVault();
            useLifecycleStore.getState().clearVaultError();
            await options.onCredentialsReset?.();
            set({
              pending: null,
              notice: {
                kind: "credentials_reset",
                clearedSecretRefs: result.clearedSecretRefs,
              },
            });
            return;
          }
          if (pending.kind === "reset_usage") {
            await resetUsageStats();
            await options.onUsageReset?.();
            set({
              pending: null,
              notice: { kind: "usage_reset" },
            });
            return;
          }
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
