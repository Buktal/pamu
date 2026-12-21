import { afterEach, describe, expect, test } from "bun:test";
import type {
  PricingSyncStatus,
  RuntimeStatusSnapshot,
  ThreadUsageSummary,
  UsageDashboardSnapshot,
  UsageResetResult,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  getRuntimeStatus,
  getThreadUsageSummary,
  getUsageDashboard,
  resetUsageStats,
  syncModelPricing,
} from "@/agent/usage";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

describe("agent/usage.ts IPC commands", () => {
  test("invokes all five usage IPC commands with exact payload shapes", async () => {
    const fake = installFakeTauriBridge();

    await getUsageDashboard({
      dateRange: "7d",
      workspaceId: "ws-1",
      threadLimit: 50,
    });
    await getUsageDashboard();
    await getThreadUsageSummary("thread-1");
    await getRuntimeStatus();
    await resetUsageStats();
    await syncModelPricing();

    expect(fake.invokes).toEqual([
      {
        command: "agent_get_usage_dashboard",
        args: {
          query: { dateRange: "7d", workspaceId: "ws-1", threadLimit: 50 },
        },
      },
      {
        command: "agent_get_usage_dashboard",
        args: { query: null },
      },
      {
        command: "agent_get_thread_usage_summary",
        args: { threadId: "thread-1" },
      },
      { command: "agent_get_runtime_status", args: undefined },
      { command: "agent_reset_usage_stats", args: undefined },
      { command: "agent_sync_model_pricing", args: undefined },
    ]);
  });

  test("delegates cleanly through scoped test transports", async () => {
    const mockDash = { rawRecordCount: 4 } as UsageDashboardSnapshot;
    const mockThread = { turns: 2 } as ThreadUsageSummary;
    const mockStatus = { instances: [] } as unknown as RuntimeStatusSnapshot;
    const mockReset: UsageResetResult = {
      deletedRawRecords: 4,
      deletedRollupRows: 1,
    };
    const mockPricing: PricingSyncStatus = {
      syncedAtMs: 123,
      modelCount: 500,
      sourceUrl: "https://example.test/prices.json",
      usingCachedFallback: false,
      cooldownUntilMs: null,
      lastError: null,
    };

    installTestTransports({
      agent: {
        getUsageDashboard: async () => mockDash,
        getThreadUsageSummary: async () => mockThread,
        getRuntimeStatus: async () => mockStatus,
        resetUsageStats: async () => mockReset,
        syncModelPricing: async () => mockPricing,
      },
    });

    expect(await getUsageDashboard()).toBe(mockDash);
    expect(await getThreadUsageSummary("t-1")).toBe(mockThread);
    expect(await getRuntimeStatus()).toBe(mockStatus);
    expect(await resetUsageStats()).toEqual(mockReset);
    expect(await syncModelPricing()).toEqual(mockPricing);
  });
});
