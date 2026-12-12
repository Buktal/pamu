/**
 * Usage telemetry, dynamic model pricing sync, local reset, and runtime status commands
 * bound directly to the typed Tauri IPC bridge.
 */
import type {
  PricingSyncStatus,
  RuntimeStatusSnapshot,
  ThreadUsageSummary,
  UsageDashboardSnapshot,
  UsageResetResult,
} from "@pamu/contracts";
import { invokeCommand } from "./bridge";
import { bindCommand } from "./transport";

export const getUsageDashboard = bindCommand("getUsageDashboard", (query) =>
  invokeCommand<UsageDashboardSnapshot>("agent_get_usage_dashboard", {
    query: query ?? null,
  }),
);

export const getThreadUsageSummary = bindCommand(
  "getThreadUsageSummary",
  (threadId) =>
    invokeCommand<ThreadUsageSummary>("agent_get_thread_usage_summary", {
      threadId,
    }),
);

export const getRuntimeStatus = bindCommand("getRuntimeStatus", () =>
  invokeCommand<RuntimeStatusSnapshot>("agent_get_runtime_status"),
);

export const resetUsageStats = bindCommand("resetUsageStats", () =>
  invokeCommand<UsageResetResult>("agent_reset_usage_stats"),
);

export const syncModelPricing = bindCommand("syncModelPricing", () =>
  invokeCommand<PricingSyncStatus>("agent_sync_model_pricing"),
);
