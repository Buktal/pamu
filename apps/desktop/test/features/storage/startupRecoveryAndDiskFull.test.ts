/**
 * Frontend unit & rendering tests for Startup Recovery Mode (all 5 failure categories)
 * and runtime physical disk-full degradation banner.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  RuntimeDiskFullStatus,
  StartupRecoveryState,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { isRuntimeDiskFullStatus } from "@/agent/eventGuards";
import {
  DISK_FULL_STATUS_QUERY_KEY,
  RuntimeDiskFullBanner,
  StartupRecoveryView,
} from "@/features/storage";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

function makeRecoveryState(
  kind: StartupRecoveryState["failure"]["kind"],
  overrides: Partial<StartupRecoveryState> = {},
): StartupRecoveryState {
  return {
    errorId: "err-26-test-001",
    dataDir: "C:\\Users\\dev\\AppData\\Roaming\\win.buktal.pamu",
    failure: {
      kind,
      summary: `Simulated ${kind}`,
      requiredBytes: kind === "disk_full" ? 64 * 1024 * 1024 : null,
      availableBytes:
        kind === "disk_full" ? 8 * 1024 * 1024 : 512 * 1024 * 1024,
      preMigrationBackup:
        kind === "migration_failed"
          ? "pre-migration-20261208T000000Z-v8.sqlite3"
          : null,
      foundVersion: kind === "higher_schema_version" ? 99 : null,
      supportedVersion: 9,
    },
    backups: [
      {
        filename: "pre-migration-20261208T000000Z-v8.sqlite3",
        sizeBytes: 4 * 1024 * 1024,
        createdAtMs: 1_765_000_000_000,
        reason: "pre_migration",
        schemaVersion: 8,
      },
    ],
    ...overrides,
  };
}

describe("Startup Recovery Mode and runtime DiskFull banner", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("higher_schema_version blocks restore and quarantine actions while preserving diagnostics and open data dir", () => {
    const html = renderToStaticMarkup(
      createElement(StartupRecoveryView, {
        initialState: makeRecoveryState("higher_schema_version"),
      }),
    );

    expect(html).toContain('data-failure-kind="higher_schema_version"');
    expect(html).toContain("err-26-test-001");
    expect(html).toContain('data-testid="recovery-open-data-dir"');
    expect(html).toContain('data-testid="recovery-export-diagnostics"');
    expect(html).toContain('data-testid="recovery-exit-app"');
    expect(html).toContain('data-testid="recovery-retry-launch"');
    // Must strictly forbid restore, quarantine, and disk-full cleanup writes on higher schema versions.
    expect(html).not.toContain('data-testid="recovery-restore-section"');
    expect(html).not.toContain('data-testid="recovery-quarantine-fresh"');
    expect(html).not.toContain('data-testid="recovery-disk-full-actions"');
  });

  test("disk_full renders quick cleanup controls and required vs available space", () => {
    const html = renderToStaticMarkup(
      createElement(StartupRecoveryView, {
        initialState: makeRecoveryState("disk_full"),
      }),
    );

    expect(html).toContain('data-failure-kind="disk_full"');
    expect(html).toContain('data-testid="recovery-disk-full-actions"');
    expect(html).toContain('data-testid="recovery-clean-cache"');
    expect(html).toContain('data-testid="recovery-clean-logs"');
    expect(html).toContain('data-testid="recovery-clean-backups"');
    expect(html).not.toContain('data-testid="recovery-restore-section"');
  });

  test("corrupt_database and migration_failed render managed backups, external picker, and quarantine action", () => {
    for (const kind of ["corrupt_database", "migration_failed"] as const) {
      const html = renderToStaticMarkup(
        createElement(StartupRecoveryView, {
          initialState: makeRecoveryState(kind),
        }),
      );
      expect(html).toContain(`data-failure-kind="${kind}"`);
      expect(html).toContain('data-testid="recovery-restore-section"');
      expect(html).toContain(
        'data-testid="recovery-restore-pre-migration-20261208T000000Z-v8.sqlite3"',
      );
      expect(html).toContain('data-testid="recovery-pick-external"');
      expect(html).toContain('data-testid="recovery-quarantine-fresh"');
    }
  });

  test("database_locked offers retry and diagnostics without destructive restore or quarantine actions", () => {
    const html = renderToStaticMarkup(
      createElement(StartupRecoveryView, {
        initialState: makeRecoveryState("database_locked"),
      }),
    );

    expect(html).toContain('data-failure-kind="database_locked"');
    expect(html).toContain('data-testid="recovery-retry-launch"');
    expect(html).not.toContain('data-testid="recovery-restore-section"');
    expect(html).not.toContain('data-testid="recovery-disk-full-actions"');
  });

  test("isRuntimeDiskFullStatus validates wire event payloads and RuntimeDiskFullBanner renders when full", () => {
    const channel = createEventChannel<RuntimeDiskFullStatus>();
    installTestTransports({
      shell: {
        getDiskFullStatus: async () => ({
          diskFull: true,
          message: "Disk full",
          requiredBytes: null,
          availableBytes: 4096,
          detectedAtMs: 1_765_000_000_000,
        }),
        subscribeDiskFull: channel.subscribe,
      },
    });

    expect(
      isRuntimeDiskFullStatus({
        diskFull: true,
        message: "Disk full",
        requiredBytes: null,
        availableBytes: 4096,
        detectedAtMs: 1_765_000_000_000,
      }),
    ).toBe(true);
    expect(isRuntimeDiskFullStatus({ diskFull: "yes" })).toBe(false);

    const queryClient = new QueryClient();
    queryClient.setQueryData<RuntimeDiskFullStatus>(
      DISK_FULL_STATUS_QUERY_KEY,
      {
        diskFull: true,
        message: "Physical disk full",
        requiredBytes: null,
        availableBytes: 4096,
        detectedAtMs: 1_765_000_000_000,
      },
    );

    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(RuntimeDiskFullBanner),
      ),
    );
    expect(html).toContain('data-testid="runtime-disk-full-banner"');
    expect(html).toContain('data-testid="disk-full-export-snapshot"');
    expect(html).toContain('data-testid="disk-full-open-data-backup"');
    expect(html).toContain('data-testid="disk-full-retry-check"');

    // When diskFull is false, banner renders nothing.
    queryClient.setQueryData<RuntimeDiskFullStatus>(
      DISK_FULL_STATUS_QUERY_KEY,
      {
        diskFull: false,
        message: null,
        requiredBytes: null,
        availableBytes: null,
        detectedAtMs: null,
      },
    );
    const clearedHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(RuntimeDiskFullBanner),
      ),
    );
    expect(clearedHtml).toBe("");
  });
});
