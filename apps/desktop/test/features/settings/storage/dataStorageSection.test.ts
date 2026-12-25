/** Acceptance for the minimal data settings page and confirmed native data actions. */
import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeExitSummary } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createExitSummary } from "#test/support/runtimeFixtures";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { DataStorageSection } from "@/features/settings/storage";
import { LocalStorageSummaryCard } from "@/features/settings/storage/DataStorageSection";
import { createDataStorageStore } from "@/features/settings/storage/dataStorageStore";
import i18n from "@/i18n";

afterEach(resetTestTransports);

describe("Data and storage", () => {
  test("renders import external chats, export, restore, credential vault reset, and local data reset actions without a storage scan", () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(DataStorageSection, {
          onImportNativeSessions: () => {},
        }),
      ),
    );
    expect(html).toContain('data-testid="data-storage-section"');
    for (const action of [
      "import-native-sessions-button",
      "export-database-snapshot-button",
      "restore-database-snapshot-button",
      "reset-credentials-vault-button",
      "reset-local-data-button",
    ]) {
      expect(html).toContain(`data-testid="${action}"`);
    }
    expect(html).toContain(i18n.t("dataStorage.importExternalTitle"));
    expect(html).not.toContain("storage-bucket-");
    expect(html).not.toContain("pre-uninstall");
  });

  test("restores the selected path only after confirmation and stays locked until restart", async () => {
    const summary = createExitSummary();
    const requests: unknown[] = [];
    installTestTransports({
      shell: {
        pickDatabaseSnapshot: async () => "E:\\Backup\\pamu.sqlite3",
        getPendingExitSummary: async () => summary,
        restoreDatabaseSnapshot: async (request) => {
          requests.push(request);
          return {
            restored: true,
            restarting: true,
            preRestoreBackup: null,
            quarantinedOriginal: null,
          };
        },
      },
    });
    const store = createDataStorageStore();
    await store.getState().prepareRestore();
    expect(requests).toEqual([]);
    expect(store.getState().pending).toEqual({
      kind: "restore",
      snapshotPath: "E:\\Backup\\pamu.sqlite3",
      summary,
    });
    await store.getState().confirm();
    await store.getState().confirm();
    await store.getState().prepareReset();
    expect(requests).toEqual([{ snapshotPath: "E:\\Backup\\pamu.sqlite3" }]);
    expect(store.getState().notice).toEqual({ kind: "restarting" });
    expect(store.getState().busy).toBe(true);
  });

  test("cancels a reset without deleting data and requires a new explicit confirmation", async () => {
    let resets = 0;
    const summary = createExitSummary();
    installTestTransports({
      shell: {
        getPendingExitSummary: async () => summary,
        resetLocalData: async () => {
          resets += 1;
        },
      },
    });
    const store = createDataStorageStore();
    await store.getState().prepareReset();
    expect(store.getState().pending).toEqual({ kind: "reset", summary });
    store.getState().cancel();
    await store.getState().confirm();
    expect(resets).toBe(0);
    await store.getState().prepareReset();
    await store.getState().confirm();
    expect(resets).toBe(1);
    expect(store.getState().busy).toBe(true);
  });

  test("blocks restore and reset when the active-work summary cannot be read", async () => {
    const error = createCommandFailure(
      "io_error",
      "Summary unavailable",
      "incident-1",
    );
    installTestTransports({
      shell: {
        pickDatabaseSnapshot: async () => "E:\\Backup\\pamu.sqlite3",
        getPendingExitSummary: async () => {
          throw error;
        },
      },
    });
    for (const action of ["prepareRestore", "prepareReset"] as const) {
      const store = createDataStorageStore();
      await store.getState()[action]();
      await store.getState().confirm();
      expect(store.getState().pending).toBeNull();
      expect(store.getState().error).toBe(error);
      expect(store.getState().busy).toBe(false);
    }
  });

  test("admits one active preparation and rejects the second without another native dialog", async () => {
    let summaries = 0;
    let resolveSummary: (summary: RuntimeExitSummary) => void = () => {};
    const pending = new Promise<RuntimeExitSummary>((resolve) => {
      resolveSummary = resolve;
    });
    installTestTransports({
      shell: {
        getPendingExitSummary: () => {
          summaries += 1;
          return pending;
        },
      },
    });
    const store = createDataStorageStore();
    const first = store.getState().prepareReset();
    await store.getState().prepareRestore();
    expect(summaries).toBe(1);
    expect(store.getState().busy).toBe(true);
    resolveSummary(createExitSummary());
    await first;
    expect(store.getState().pending?.kind).toBe("reset");
  });

  test("cancelling a file picker or export reports no completed operation", async () => {
    installTestTransports({
      shell: {
        pickDatabaseSnapshot: async () => null,
        exportDatabaseSnapshot: async () => ({
          saved: false,
          filePath: null,
          bytesWritten: 0,
        }),
      },
    });
    const store = createDataStorageStore();
    await store.getState().prepareRestore();
    await store.getState().exportSnapshot();
    expect(store.getState().pending).toBeNull();
    expect(store.getState().notice).toBeNull();
    expect(store.getState().error).toBeNull();
  });

  test("preserves a failed confirmation for retry with the original incident", async () => {
    const error = createCommandFailure(
      "invalid_backup",
      "Invalid snapshot",
      "incident-2",
    );
    installTestTransports({
      shell: {
        pickDatabaseSnapshot: async () => "E:\\Backup\\pamu.sqlite3",
        getPendingExitSummary: async () => createExitSummary(),
        restoreDatabaseSnapshot: async () => {
          throw error;
        },
      },
    });
    const store = createDataStorageStore();
    await store.getState().prepareRestore();
    await store.getState().confirm();
    expect(store.getState().pending?.kind).toBe("restore");
    expect(store.getState().error).toBe(error);
    expect(store.getState().busy).toBe(false);
  });

  test("resets the credential vault only after confirmation, invokes reload callback, and surfaces cleared counts", async () => {
    let vaultResets = 0;
    let reloads = 0;
    installTestTransports({
      shell: {
        resetCredentialsVault: async () => {
          vaultResets += 1;
          return { removedVaultFile: true, clearedSecretRefs: 3 };
        },
      },
    });
    const store = createDataStorageStore({
      onCredentialsReset: () => {
        reloads += 1;
      },
    });

    store.getState().prepareResetCredentials();
    expect(store.getState().pending).toEqual({ kind: "reset_credentials" });
    store.getState().cancel();
    await store.getState().confirm();
    expect(vaultResets).toBe(0);

    store.getState().prepareResetCredentials();
    await store.getState().confirm();
    expect(vaultResets).toBe(1);
    expect(reloads).toBe(1);
    expect(store.getState().pending).toBeNull();
    expect(store.getState().busy).toBe(false);
    expect(store.getState().notice).toEqual({
      kind: "credentials_reset",
      clearedSecretRefs: 3,
    });
  });

  test("loads O(1) local storage info, opens the data directory, and renders the summary card", async () => {
    let opened = 0;
    const sample = {
      dataDir: "/home/demo/.local/share/win.buktal.pamu",
      databasePath: "/home/demo/.local/share/win.buktal.pamu/agent.sqlite3",
      databaseBytes: 2 * 1024 * 1024,
    };
    installTestTransports({
      shell: {
        getLocalStorageInfo: async () => sample,
        openLocalDataDir: async () => {
          opened += 1;
        },
      },
    });
    const store = createDataStorageStore();
    await store.getState().loadStorageInfo();
    expect(store.getState().storageInfo).toEqual(sample);

    await store.getState().openDataDir();
    expect(opened).toBe(1);

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(LocalStorageSummaryCard, {
          storageInfo: sample,
          busy: false,
          onOpenDataDir: () => {},
        }),
      ),
    );
    expect(html).toContain('data-testid="local-storage-summary-card"');
    expect(html).toContain('data-testid="local-storage-database-size"');
    expect(html).toContain("2.0 MB");
    expect(html).toContain('data-testid="open-data-dir-button"');
    expect(html).toContain('data-testid="copy-data-dir-button"');
    expect(html).not.toContain("storage-bucket-");
  });
});
