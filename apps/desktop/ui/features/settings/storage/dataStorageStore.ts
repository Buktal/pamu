/** Owns portable settings transfer, snapshot, credential vault reset, and local-history reset actions. */
import type {
  LocalStorageInfo,
  RuntimeExitSummary,
  SettingsImportMode,
  SettingsImportPreview,
} from "@pamu/contracts";
import { createStore } from "zustand/vanilla";
import {
  exportDatabaseSnapshot,
  exportSettings as exportSettingsCommand,
  getLocalStorageInfo,
  getPendingExitSummary,
  importSettings as importSettingsCommand,
  openLocalDataDir,
  openSettingsFile as openSettingsFileCommand,
  pickDatabaseSnapshot,
  pickSettingsImport,
  previewSettingsImport,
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
  | { kind: "reset_usage" }
  | {
      kind: "import_settings";
      filePath: string;
      mode: SettingsImportMode;
      preview: SettingsImportPreview;
      loadingPreview: boolean;
    };

export type DataStorageNotice =
  | { kind: "exported"; bytesWritten: number }
  | {
      kind: "settings_exported";
      bytesWritten: number;
      redactedSecretRefs: number;
    }
  | { kind: "settings_imported"; backupFile: string | null }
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
  openSettingsFile: () => Promise<void>;
  exportSettings: () => Promise<void>;
  prepareImportSettings: () => Promise<void>;
  setImportSettingsMode: (mode: SettingsImportMode) => Promise<void>;
  exportSnapshot: () => Promise<void>;
  prepareRestore: () => Promise<void>;
  prepareReset: () => Promise<void>;
  prepareResetCredentials: () => void;
  prepareResetUsage: () => void;
  confirm: () => Promise<void>;
  cancel: () => void;
}

export interface CreateDataStorageStoreOptions {
  onSettingsImported?: () => Promise<void> | void;
  onCredentialsReset?: () => Promise<void> | void;
  onUsageReset?: () => Promise<void> | void;
}

type SetState = (
  partial:
    | Partial<DataStorageState>
    | ((state: DataStorageState) => Partial<DataStorageState>),
) => void;
type GetState = () => DataStorageState;

async function runDataStorageConfirm(
  pending: PendingDataAction,
  options: CreateDataStorageStoreOptions,
  set: SetState,
): Promise<void> {
  if (pending.kind === "import_settings") {
    const result = await importSettingsCommand({
      filePath: pending.filePath,
      mode: pending.mode,
    });
    await options.onSettingsImported?.();
    set({
      pending: null,
      notice: {
        kind: "settings_imported",
        backupFile: result.backupFile,
      },
    });
    return;
  }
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
}

async function switchImportSettingsMode(
  mode: SettingsImportMode,
  set: SetState,
  get: GetState,
): Promise<void> {
  const current = get().pending;
  if (
    get().busy ||
    current?.kind !== "import_settings" ||
    current.loadingPreview ||
    current.mode === mode
  ) {
    return;
  }
  set({
    error: null,
    pending: { ...current, mode, loadingPreview: true },
  });
  try {
    const preview = await previewSettingsImport({
      filePath: current.filePath,
      mode,
    });
    const latest = get().pending;
    if (
      latest?.kind === "import_settings" &&
      latest.filePath === current.filePath
    ) {
      set({
        pending: { ...latest, mode, preview, loadingPreview: false },
      });
    }
  } catch (error) {
    const latest = get().pending;
    if (latest?.kind === "import_settings") {
      set({
        error,
        pending: { ...latest, mode: current.mode, loadingPreview: false },
      });
    } else {
      set({ error });
    }
  }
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
          set({ storageInfo: await getLocalStorageInfo() });
        } catch {
          // Leave summary hidden when host metadata is unavailable.
        }
      },
      openDataDir: () => runAction(() => openLocalDataDir()),
      openSettingsFile: () => runAction(() => openSettingsFileCommand()),
      exportSettings: () =>
        runAction(async () => {
          const result = await exportSettingsCommand();
          if (result.saved) {
            set({
              notice: {
                kind: "settings_exported",
                bytesWritten: result.bytesWritten,
                redactedSecretRefs: result.redactedSecretRefs,
              },
            });
          }
        }),
      prepareImportSettings: () =>
        runAction(async () => {
          const filePath = await pickSettingsImport();
          if (filePath === null) return;
          const preview = await previewSettingsImport({
            filePath,
            mode: "merge",
          });
          set({
            pending: {
              kind: "import_settings",
              filePath,
              mode: "merge",
              preview,
              loadingPreview: false,
            },
          });
        }),
      setImportSettingsMode: (mode) => switchImportSettingsMode(mode, set, get),
      exportSnapshot: () =>
        runAction(async () => {
          const result = await exportDatabaseSnapshot();
          if (!result.saved) return;
          set({
            notice: { kind: "exported", bytesWritten: result.bytesWritten },
          });
          try {
            set({ storageInfo: await getLocalStorageInfo() });
          } catch {
            // Keep the prior storage summary if refreshing size fails.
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
        if (!get().busy) {
          set({
            pending: { kind: "reset_credentials" },
            notice: null,
            error: null,
          });
        }
      },
      prepareResetUsage: () => {
        if (!get().busy) {
          set({ pending: { kind: "reset_usage" }, notice: null, error: null });
        }
      },
      confirm: () => {
        const pending = get().pending;
        if (
          !pending ||
          (pending.kind === "import_settings" && pending.loadingPreview)
        ) {
          return Promise.resolve();
        }
        return runAction(() => runDataStorageConfirm(pending, options, set));
      },
      cancel: () => {
        if (!get().busy) set({ pending: null, error: null });
      },
    };
  });
}
