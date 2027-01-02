/** Acceptance for the minimal data settings page and confirmed native data actions. */
import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeExitSummary } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { decodeHtml } from "#test/support/html";
import { createExitSummary } from "#test/support/runtimeFixtures";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { DataStorageSection } from "@/features/settings/storage";
import { CleanupImpactSummary } from "@/features/settings/storage/CleanupConfirmDialogs";
import {
  DataStorageShutdownConfirmContent,
  LocalStorageSummaryCard,
} from "@/features/settings/storage/DataStorageSection";
import { createDataStorageStore } from "@/features/settings/storage/dataStorageStore";
import { SettingsImportConfirmContent } from "@/features/settings/storage/SettingsImportConfirmDialog";
import i18n from "@/i18n";

function DataStorageRenderProbe({
  onRender,
}: {
  onRender: (node: React.ReactNode) => void;
}) {
  onRender(DataStorageSection({}));
  return null;
}

afterEach(resetTestTransports);

describe("Data and storage", () => {
  test("renders import external chats, export, restore, credential vault reset, and local data reset actions without a storage scan", async () => {
    for (const locale of ["en-US", "zh-CN"] as const) {
      await i18n.changeLanguage(locale);
      const html = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(DataStorageSection, {
            onImportNativeSessions: () => {},
          }),
        ),
      );
      const decodedHtml = decodeHtml(html);
      expect(html).toContain('data-testid="data-storage-section"');
      for (const action of [
        "import-native-sessions-button",
        "export-database-snapshot-button",
        "restore-database-snapshot-button",
        "reset-credentials-vault-button",
        "reset-usage-stats-button",
        "reset-local-data-button",
      ]) {
        expect(html).toContain(`data-testid="${action}"`);
      }
      expect(decodedHtml).toContain(i18n.t("dataStorage.backupSectionTitle"));
      expect(decodedHtml).toContain(i18n.t("dataStorage.cleanupSectionTitle"));
      expect(decodedHtml).toContain(i18n.t("dataStorage.importExternalTitle"));
      expect(html.indexOf("reset-usage-stats-button")).toBeGreaterThan(-1);
      expect(html.indexOf("reset-usage-stats-button")).toBeLessThan(
        html.indexOf("reset-credentials-vault-button"),
      );
      expect(html.indexOf("reset-credentials-vault-button")).toBeLessThan(
        html.indexOf("reset-local-data-button"),
      );
      expect(html).not.toContain("storage-bucket-");
      expect(html).not.toContain("pre-uninstall");
    }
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

  test("clears local usage stats only after confirmation and invokes cache invalidation callback", async () => {
    let resetCalls = 0;
    let invalidated = 0;
    installTestTransports({
      agent: {
        resetUsageStats: async () => {
          resetCalls += 1;
          return { deletedRawRecords: 12, deletedRollupRows: 3 };
        },
      },
    });
    const store = createDataStorageStore({
      onUsageReset: () => {
        invalidated += 1;
      },
    });
    store.getState().prepareResetUsage();
    expect(store.getState().pending).toEqual({ kind: "reset_usage" });
    expect(resetCalls).toBe(0);
    await store.getState().confirm();
    expect(resetCalls).toBe(1);
    expect(invalidated).toBe(1);
    expect(store.getState().pending).toBeNull();
    expect(store.getState().notice).toEqual({ kind: "usage_reset" });
    expect(store.getState().busy).toBe(false);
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
      dataDir: "/home/demo/.local/share/pamu",
      databasePath: "/home/demo/.local/share/pamu/agent.sqlite3",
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
    expect(decodeHtml(html)).toContain(
      i18n.t("dataStorage.storageSectionTitle"),
    );
    expect(html).toContain('data-testid="local-storage-data-dir"');
    expect(html).toContain("/home/demo/.local/share/pamu");
    expect(html).toContain('data-testid="local-storage-database-size"');
    expect(html).toContain("2.0 MB");
    expect(html).toContain('data-testid="open-data-dir-button"');
    expect(html).toContain('data-testid="copy-data-dir-button"');
    expect(html).not.toContain("text-xs");
    expect(html).not.toContain("...");
    expect(html).not.toContain("storage-bucket-");
  });

  test("renders restore snapshot path untruncated at text-sm and reset ack checkbox inline", () => {
    const longPath =
      "C:\\Users\\developer\\Documents\\Backups\\2026\\pamu-production-snapshot-archive-01.sqlite3";
    const restoreHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(DataStorageShutdownConfirmContent, {
          kind: "restore",
          snapshotPath: longPath,
          errorText: null,
          ackChecked: false,
          busy: false,
          onAckCheckedChange: () => {},
        }),
      ),
    );
    expect(restoreHtml).toContain('data-testid="restore-snapshot-path"');
    expect(restoreHtml).toContain(longPath);
    expect(restoreHtml).toContain("font-mono text-sm");
    expect(restoreHtml).not.toContain("text-xs");

    const resetHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(DataStorageShutdownConfirmContent, {
          kind: "reset",
          errorText: null,
          ackChecked: false,
          busy: false,
          onAckCheckedChange: () => {},
        }),
      ),
    );
    expect(resetHtml).toContain('data-testid="ack-reset-local-data-checkbox"');
    expect(resetHtml).toContain(
      'data-testid="reset-local-data-impact-summary"',
    );
    expect(resetHtml).not.toContain("bg-destructive-surface");
    expect(resetHtml).not.toContain("border-destructive/30");
  });

  test("renders structured cleared-vs-retained impact summaries and orders active tasks above the reset ack checkbox in zh-CN and en-US", async () => {
    const activeSummary: RuntimeExitSummary = {
      ...createExitSummary(),
      activeTurns: [
        {
          threadId: "thread-1",
          turnId: "turn-1",
          threadTitle: "Refactor settings dialogs",
          provider: "claude",
          status: "running",
          pendingRequests: 0,
        },
      ],
    };

    for (const locale of ["zh-CN", "en-US"] as const) {
      await i18n.changeLanguage(locale);

      const usageImpactHtml = decodeHtml(
        renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(CleanupImpactSummary, {
              testId: "reset-usage-impact-summary",
              removedLabel: i18n.t("dataStorage.impactClearedLabel"),
              removedItems: i18n.t("dataStorage.resetUsageImpactRemoved"),
              retainedLabel: i18n.t("dataStorage.impactRetainedLabel"),
              retainedItems: i18n.t("dataStorage.resetUsageImpactRetained"),
            }),
          ),
        ),
      );
      expect(usageImpactHtml).toContain(
        'data-testid="reset-usage-impact-summary"',
      );
      expect(usageImpactHtml).toContain("border-y border-border-subtle");
      expect(usageImpactHtml).not.toContain("bg-surface-recessed");
      expect(usageImpactHtml).toContain(
        i18n.t("dataStorage.resetUsageImpactRemoved"),
      );
      expect(usageImpactHtml).toContain(
        i18n.t("dataStorage.resetUsageImpactRetained"),
      );

      const resetWithTasksHtml = decodeHtml(
        renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(DataStorageShutdownConfirmContent, {
              kind: "reset",
              summary: activeSummary,
              errorText: null,
              ackChecked: false,
              busy: false,
              onAckCheckedChange: () => {},
            }),
          ),
        ),
      );
      const impactIdx = resetWithTasksHtml.indexOf(
        'data-testid="reset-local-data-impact-summary"',
      );
      const tasksIdx = resetWithTasksHtml.indexOf(
        'data-testid="task-work-summary"',
      );
      const ackIdx = resetWithTasksHtml.indexOf(
        'data-testid="ack-reset-local-data-checkbox"',
      );
      expect(impactIdx).toBeGreaterThan(-1);
      expect(tasksIdx).toBeGreaterThan(impactIdx);
      expect(ackIdx).toBeGreaterThan(tasksIdx);
      expect(resetWithTasksHtml).toContain("Refactor settings dialogs");
      expect(resetWithTasksHtml).toContain(
        i18n.t("dataStorage.resetImpactRemoved"),
      );
      expect(resetWithTasksHtml).toContain(
        i18n.t("dataStorage.resetImpactRetained"),
      );
    }

    await i18n.changeLanguage("zh-CN");
    expect(i18n.t("dataStorage.confirmResetUsage")).toBe("清除用量统计？");
    expect(i18n.t("dataStorage.confirmResetCredentials")).toBe(
      "清除已保存凭据？",
    );
    expect(i18n.t("dataStorage.confirmReset")).toBe("重置本地数据？");
  });

  test("renders Open settings.json, Export settings, and Import settings in expected card order", async () => {
    for (const locale of ["en-US", "zh-CN"] as const) {
      await i18n.changeLanguage(locale);
      const sectionHtml = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(DataStorageSection, {
            onImportNativeSessions: () => {},
          }),
        ),
      );
      const exportSettingsIdx = sectionHtml.indexOf(
        'data-testid="export-settings-button"',
      );
      const importSettingsIdx = sectionHtml.indexOf(
        'data-testid="import-settings-button"',
      );
      const exportSnapshotIdx = sectionHtml.indexOf(
        'data-testid="export-database-snapshot-button"',
      );
      expect(exportSettingsIdx).toBeGreaterThan(-1);
      expect(importSettingsIdx).toBeGreaterThan(exportSettingsIdx);
      expect(exportSnapshotIdx).toBeGreaterThan(importSettingsIdx);

      const summaryHtml = decodeHtml(
        renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(LocalStorageSummaryCard, {
              storageInfo: {
                dataDir: "/tmp/pamu-data",
                databasePath: "/tmp/pamu-data/agent.sqlite3",
                databaseBytes: 2048,
              },
              busy: false,
              onOpenDataDir: () => {},
              onOpenSettingsFile: () => {},
            }),
          ),
        ),
      );
      const dirIdx = summaryHtml.indexOf('data-testid="open-data-dir-button"');
      const settingsFileIdx = summaryHtml.indexOf(
        'data-testid="open-settings-file-button"',
      );
      const dbIdx = summaryHtml.indexOf(
        'data-testid="local-storage-database-size"',
      );
      expect(dirIdx).toBeGreaterThan(-1);
      expect(settingsFileIdx).toBeGreaterThan(dirIdx);
      expect(dbIdx).toBeGreaterThan(settingsFileIdx);
      expect(summaryHtml).toContain(
        i18n.t("dataStorage.openSettingsFileAction"),
      );
    }
  });

  test("opens settings.json, exports portable settings, and previews merge vs replace before importing", async () => {
    let openedSettings = 0;
    let reloaded = 0;
    const previewRequests: Array<{ filePath: string; mode: string }> = [];
    const importRequests: Array<{ filePath: string; mode: string }> = [];
    installTestTransports({
      shell: {
        openSettingsFile: async () => {
          openedSettings += 1;
        },
        exportSettings: async () => ({
          saved: true,
          filePath: "/tmp/pamu-settings.json",
          bytesWritten: 1536,
          redactedSecretRefs: 2,
        }),
        pickSettingsImport: async () => "/tmp/incoming-settings.json",
        previewSettingsImport: async (request) => {
          previewRequests.push(request);
          return {
            filePath: request.filePath,
            mode: request.mode,
            changedPreferenceCount: request.mode === "replace" ? 4 : 2,
            changedProviderCount: 1,
            changedExternalMcpCount: 1,
            changedShortcutCount: request.mode === "replace" ? 1 : 0,
            changedCommandRuleScopeCount: 0,
            skippedKeys: ["uiZoomPercent"],
            skippedEntries: [],
            strippedSecretRefs: 1,
            preservedLocalSecretRefs: request.mode === "merge" ? 2 : 0,
          };
        },
        importSettings: async (request) => {
          importRequests.push(request);
          return {
            imported: true,
            mode: request.mode,
            backupFile: "settings.json.backup-1700000000",
            changedPreferenceCount: 4,
            changedProviderCount: 1,
            changedExternalMcpCount: 1,
            changedShortcutCount: 1,
            changedCommandRuleScopeCount: 0,
            skippedKeys: ["uiZoomPercent"],
            skippedEntries: [],
            strippedSecretRefs: 1,
            preservedLocalSecretRefs: 0,
          };
        },
      },
    });

    const store = createDataStorageStore({
      onSettingsImported: () => {
        reloaded += 1;
      },
    });

    await store.getState().openSettingsFile();
    expect(openedSettings).toBe(1);

    await store.getState().exportSettings();
    expect(store.getState().notice).toEqual({
      kind: "settings_exported",
      bytesWritten: 1536,
      redactedSecretRefs: 2,
    });

    await store.getState().prepareImportSettings();
    expect(importRequests).toEqual([]);
    expect(previewRequests).toEqual([
      { filePath: "/tmp/incoming-settings.json", mode: "merge" },
    ]);
    expect(store.getState().pending?.kind).toBe("import_settings");

    await store.getState().setImportSettingsMode("replace");
    expect(previewRequests).toEqual([
      { filePath: "/tmp/incoming-settings.json", mode: "merge" },
      { filePath: "/tmp/incoming-settings.json", mode: "replace" },
    ]);

    await store.getState().confirm();
    expect(importRequests).toEqual([
      { filePath: "/tmp/incoming-settings.json", mode: "replace" },
    ]);
    expect(reloaded).toBe(1);
    expect(store.getState().pending).toBeNull();
    expect(store.getState().notice).toEqual({
      kind: "settings_imported",
      backupFile: "settings.json.backup-1700000000",
    });
  });

  test("renders SettingsImportConfirmContent preview summary in en-US and zh-CN", async () => {
    for (const locale of ["en-US", "zh-CN"] as const) {
      await i18n.changeLanguage(locale);
      const html = decodeHtml(
        renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(SettingsImportConfirmContent, {
              busy: false,
              filePath: "/tmp/incoming-settings.json",
              mode: "merge",
              preview: {
                filePath: "/tmp/incoming-settings.json",
                mode: "merge",
                changedPreferenceCount: 2,
                changedProviderCount: 1,
                changedExternalMcpCount: 0,
                changedShortcutCount: 0,
                changedCommandRuleScopeCount: 0,
                skippedKeys: ["uiZoomPercent"],
                skippedEntries: [],
                strippedSecretRefs: 1,
                preservedLocalSecretRefs: 2,
              },
              loadingPreview: false,
              errorText: null,
              onModeChange: () => {},
            }),
          ),
        ),
      );
      expect(html).toContain('data-testid="settings-import-preview-summary"');
      expect(html).toContain("/tmp/incoming-settings.json");
      expect(html).toContain("uiZoomPercent");
      expect(html).toContain(i18n.t("dataStorage.importSettingsModeMerge"));
      expect(html).toContain(i18n.t("dataStorage.importSettingsModeReplace"));
    }
  });

  test("omits redundant checkbox in clear-credentials dialog and discloses Local MCP HTTP shutdown bilingually", async () => {
    await i18n.changeLanguage("zh-CN");
    expect(i18n.t("dataStorage.resetCredentialsDescription")).toContain(
      "本地 MCP HTTP",
    );
    expect(i18n.t("dataStorage.resetCredentialsWarning")).toContain("本地 MCP");
    expect(i18n.t("dataStorage.resetCredentialsWarning")).toContain("HTTP");
    expect(i18n.t("dataStorage.resetCredentialsImpactRemoved")).toContain(
      "本地 MCP HTTP",
    );

    await i18n.changeLanguage("en-US");
    expect(i18n.t("dataStorage.resetCredentialsDescription")).toContain(
      "Local MCP HTTP",
    );
    expect(i18n.t("dataStorage.resetCredentialsWarning")).toContain(
      "Local MCP HTTP",
    );
    expect(i18n.t("dataStorage.resetCredentialsImpactRemoved")).toContain(
      "Local MCP HTTP",
    );

    // Render DataStorageSection and inspect the credentials confirm dialog props directly.
    const { Children, isValidElement } = await import("react");
    type AnyEl = React.ReactElement<Record<string, unknown>>;
    const findEl = (
      node: React.ReactNode,
      pred: (el: AnyEl) => boolean,
    ): AnyEl | null => {
      if (!node) return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findEl(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement(node)) return null;
      const el = node as AnyEl;
      if (pred(el)) return el;
      if (el.props.children !== undefined) {
        for (const child of Children.toArray(
          el.props.children as React.ReactNode,
        )) {
          const hit = findEl(child, pred);
          if (hit) return hit;
        }
      }
      return null;
    };
    let tree: React.ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(DataStorageRenderProbe, {
          onRender: (node) => {
            tree = node;
          },
        }),
      ),
    );
    const credDialog = findEl(
      tree,
      (el) => el.props.contentTestId === "reset-credentials-confirm-dialog",
    );
    expect(credDialog).not.toBeNull();
    expect(credDialog?.props.confirmDisabled).toBeUndefined();
    const ackCheckbox = findEl(
      credDialog?.props.children as React.ReactNode,
      (el) => el.props.testId === "ack-reset-credentials-checkbox",
    );
    expect(ackCheckbox).toBeNull();
  });
});
