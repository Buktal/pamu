/**
 * Frontend acceptance tests for Settings -> Data & Backup workbench
 * and Cross-Platform Pre-Uninstall Cleanup Wizard defaults & red-line notices.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { LocalStorageOverview } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  DATA_BACKUP_OVERVIEW_QUERY_KEY,
  DataBackupSection,
  DEFAULT_PRE_UNINSTALL_REQUEST,
  PreUninstallCleanupBody,
} from "@/features/storage";
import i18n from "@/i18n";
import {
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

function makeOverview(): LocalStorageOverview {
  return {
    dataDir: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu",
    availableDiskBytes: 24 * 1024 * 1024 * 1024,
    buckets: [
      {
        category: "database",
        path: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\agent.sqlite3",
        bytes: 12 * 1024 * 1024,
        fileCount: 3,
        cleanable: false,
      },
      {
        category: "backups",
        path: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\backups",
        bytes: 20 * 1024 * 1024,
        fileCount: 2,
        cleanable: true,
      },
      {
        category: "logs",
        path: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\logs",
        bytes: 3 * 1024 * 1024,
        fileCount: 4,
        cleanable: true,
      },
      {
        category: "cache",
        path: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\cache",
        bytes: 5 * 1024 * 1024,
        fileCount: 12,
        cleanable: true,
      },
      {
        category: "settings_and_secrets",
        path: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\settings.json",
        bytes: 4096,
        fileCount: 2,
        cleanable: false,
      },
      {
        category: "managed_worktrees",
        path: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\worktrees",
        bytes: 180 * 1024 * 1024,
        fileCount: 420,
        cleanable: false,
      },
    ],
    backups: [
      {
        filename: "pre-migration-20261208T000000Z-v8.sqlite3",
        sizeBytes: 10 * 1024 * 1024,
        createdAtMs: 1_765_000_000_000,
        reason: "pre_migration",
        schemaVersion: 8,
      },
      {
        filename: "manual-20261208T010000Z-v9.sqlite3",
        sizeBytes: 10 * 1024 * 1024,
        createdAtMs: 1_765_003_600_000,
        reason: "manual",
        schemaVersion: 9,
      },
    ],
  };
}

describe("Settings -> Data & Backup workbench and pre-uninstall wizard", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("DataBackupSection renders snapshot actions, all 6 storage buckets, protected Managed Worktrees badge, and whitelisted cleanup buttons", () => {
    const overview = makeOverview();
    installTestTransports({
      shell: {
        getLocalStorageOverview: async () => overview,
      },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(DATA_BACKUP_OVERVIEW_QUERY_KEY, overview);

    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          I18nextProvider,
          { i18n },
          createElement(DataBackupSection),
        ),
      ),
    );

    expect(html).toContain('data-testid="data-backup-section"');
    expect(html).toContain('data-testid="create-database-backup-button"');
    expect(html).toContain('data-testid="export-database-snapshot-button"');
    expect(html).toContain('data-testid="restore-external-snapshot-button"');
    expect(html).toContain(
      'data-testid="backup-restore-pre-migration-20261208T000000Z-v8.sqlite3"',
    );
    expect(html).toContain(
      'data-testid="backup-delete-manual-20261208T010000Z-v9.sqlite3"',
    );

    // All 6 buckets rendered.
    for (const cat of [
      "database",
      "backups",
      "logs",
      "cache",
      "settings_and_secrets",
      "managed_worktrees",
    ]) {
      expect(html).toContain(`data-testid="storage-bucket-${cat}"`);
    }
    // Managed Worktrees is protected read-only; only whitelisted targets have quick-clean buttons.
    expect(html).toContain('data-testid="bucket-protected-badge"');
    expect(html).toContain('data-testid="quick-clean-cache"');
    expect(html).toContain('data-testid="quick-clean-old_logs"');
    expect(html).toContain('data-testid="quick-clean-old_backups"');
    expect(html).not.toContain("quick-clean-managed_worktrees");
    expect(html).not.toContain("quick-clean-database");
    expect(html).toContain('data-testid="open-pre-uninstall-wizard-button"');
  });

  test("PreUninstallCleanupBody defaults settings/secrets to false and surfaces export-first CTA and ownership red lines", () => {
    expect(DEFAULT_PRE_UNINSTALL_REQUEST.deleteDatabaseAndBackups).toBe(true);
    expect(DEFAULT_PRE_UNINSTALL_REQUEST.deleteCacheAndLogs).toBe(true);
    expect(DEFAULT_PRE_UNINSTALL_REQUEST.deleteSettingsAndSecrets).toBe(false);
    expect(DEFAULT_PRE_UNINSTALL_REQUEST.exitAfterCleanup).toBe(true);

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(PreUninstallCleanupBody, {
          request: DEFAULT_PRE_UNINSTALL_REQUEST,
          managedWorktreesPath:
            "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu\\worktrees",
          busy: false,
          exporting: false,
          notice: null,
          errorText: null,
          onChange: () => {},
          onExportFirst: () => {},
          onCancel: () => {},
          onProceed: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="wizard-export-snapshot-first"');
    expect(html).toContain('data-testid="wizard-opt-database"');
    expect(html).toContain('data-testid="wizard-opt-cache-logs"');
    expect(html).toContain('data-testid="wizard-opt-settings-secrets"');
    expect(html).toContain('data-testid="wizard-proceed-confirm"');
    expect(html).toContain('data-testid="wizard-worktrees-path"');
    expect(html).toContain("win.buktal.pamu\\worktrees");
    expect(html).toContain("~/.claude");
  });
});
