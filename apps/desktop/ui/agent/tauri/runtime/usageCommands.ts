/**
 * Usage telemetry, dynamic model pricing sync, external CLI log scanning,
 * local usage reset, and runtime status command shard of the Tauri desktop adapter.
 */
import type {
  ExternalScanStatus,
  PricingSyncStatus,
  RuntimeStatusSnapshot,
  ThreadUsageSummary,
  UsageDashboardSnapshot,
  UsageResetResult,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Usage telemetry dashboard, thread summary, pricing sync, scan, and runtime status commands. */
export type RuntimeUsageCommands = Pick<
  AgentTransport,
  | "getUsageDashboard"
  | "getThreadUsageSummary"
  | "getRuntimeStatus"
  | "resetUsageStats"
  | "syncModelPricing"
  | "scanExternalUsage"
>;

// Creates the Runtime usage telemetry and runtime status command shard bound to `bridge`.
export function createRuntimeUsageCommands(
  bridge: TauriBridge,
): RuntimeUsageCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Returns reconciled dashboard metrics combining raw usage_records and daily rollups.
    getUsageDashboard: (query) =>
      invoke<UsageDashboardSnapshot>("agent_get_usage_dashboard", {
        query: query ?? null,
      }),
    // Returns cumulative tokens, cache hit rate, and three-state cost for one active thread.
    getThreadUsageSummary: (threadId) =>
      invoke<ThreadUsageSummary>("agent_get_thread_usage_summary", {
        threadId,
      }),
    // Returns enabled instance readiness, latest probe status, and recent failures without network polling.
    getRuntimeStatus: () =>
      invoke<RuntimeStatusSnapshot>("agent_get_runtime_status"),
    // Atomically wipes local usage records, daily rollups, and external scan cursors.
    resetUsageStats: () => invoke<UsageResetResult>("agent_reset_usage_stats"),
    // Triggers manual remote model pricing catalog synchronization.
    syncModelPricing: () =>
      invoke<PricingSyncStatus>("agent_sync_model_pricing"),
    // Triggers incremental external local CLI session log scanning.
    scanExternalUsage: () =>
      invoke<ExternalScanStatus>("agent_scan_external_usage"),
  };
}
