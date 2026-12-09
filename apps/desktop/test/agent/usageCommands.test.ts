import { afterEach, describe, expect, test } from "bun:test";
import type {
  ExternalScanStatus,
  PricingSyncStatus,
  RuntimeStatusSnapshot,
  ThreadUsageSummary,
  UsageDashboardSnapshot,
  UsageResetResult,
} from "@pamu/contracts";
import type { TauriBridge } from "@/agent/tauri/bridge";
import { createRuntimeUsageCommands } from "@/agent/tauri/runtime/usageCommands";
import {
  getRuntimeStatus,
  getThreadUsageSummary,
  getUsageDashboard,
  resetUsageStats,
  scanExternalUsage,
  syncModelPricing,
} from "@/agent/usage";
import {
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

describe("usageCommands Tauri IPC shard", () => {
  test("invokes all six usage IPC commands with exact payload shapes", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    const bridge: TauriBridge = {
      isTauri: () => true,
      randomUUID: () => "00000000-0000-4000-8000-000000000001",
      invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args });
        return {} as T;
      },
      listen: async () => () => {},
      createChannel: <T>() => ({
        onmessage: (_response: T) => {},
      }),
      getCurrentWindow: () => {
        throw new Error("unused");
      },
    };

    const commands = createRuntimeUsageCommands(bridge);
    await commands.getUsageDashboard({
      originFilter: "pamu",
      dateRange: "7d",
      threadLimit: 50,
    });
    await commands.getUsageDashboard();
    await commands.getThreadUsageSummary("thread-1");
    await commands.getRuntimeStatus();
    await commands.resetUsageStats();
    await commands.syncModelPricing();
    await commands.scanExternalUsage();

    expect(calls).toEqual([
      {
        cmd: "agent_get_usage_dashboard",
        args: {
          query: { originFilter: "pamu", dateRange: "7d", threadLimit: 50 },
        },
      },
      {
        cmd: "agent_get_usage_dashboard",
        args: { query: null },
      },
      {
        cmd: "agent_get_thread_usage_summary",
        args: { threadId: "thread-1" },
      },
      { cmd: "agent_get_runtime_status", args: undefined },
      { cmd: "agent_reset_usage_stats", args: undefined },
      { cmd: "agent_sync_model_pricing", args: undefined },
      { cmd: "agent_scan_external_usage", args: undefined },
    ]);
  });

  test("agent/usage.ts delegates cleanly through scoped test transports", async () => {
    const mockDash = { rawRecordCount: 4 } as UsageDashboardSnapshot;
    const mockThread = { turns: 2 } as ThreadUsageSummary;
    const mockStatus = { instances: [] } as unknown as RuntimeStatusSnapshot;
    const mockReset: UsageResetResult = {
      deletedRawRecords: 4,
      deletedRollupRows: 1,
      deletedScanCursors: 2,
    };
    const mockPricing: PricingSyncStatus = {
      syncedAtMs: 123,
      modelCount: 500,
      sourceUrl: "https://example.test/prices.json",
      usingCachedFallback: false,
      cooldownUntilMs: null,
      lastError: null,
    };
    const mockScan: ExternalScanStatus = {
      lastScannedAtMs: 456,
      scannedFiles: 3,
      importedRecords: 12,
      skippedMalformedLines: 0,
      timedOut: false,
      abortedFailClosed: false,
      lastError: null,
    };

    installTestTransports({
      agent: {
        getUsageDashboard: async () => mockDash,
        getThreadUsageSummary: async () => mockThread,
        getRuntimeStatus: async () => mockStatus,
        resetUsageStats: async () => mockReset,
        syncModelPricing: async () => mockPricing,
        scanExternalUsage: async () => mockScan,
      },
    });

    expect(await getUsageDashboard()).toBe(mockDash);
    expect(await getThreadUsageSummary("t-1")).toBe(mockThread);
    expect(await getRuntimeStatus()).toBe(mockStatus);
    expect(await resetUsageStats()).toEqual(mockReset);
    expect(await syncModelPricing()).toEqual(mockPricing);
    expect(await scanExternalUsage()).toEqual(mockScan);
  });
});
