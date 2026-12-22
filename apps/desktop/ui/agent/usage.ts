/**
 * Usage telemetry, dynamic model pricing sync, local reset, and runtime status commands
 * bound directly to the generated `tauri-specta` IPC bindings.
 */
import {
  commands as ipcCommands,
  RUNTIME_QUOTA_UPDATED_EVENT,
} from "@pamu/contracts";
import { listenEvent, unwrapCommand } from "./bridge";
import { bindCommand } from "./transport";

export const getUsageDashboard = bindCommand("getUsageDashboard", (query) =>
  unwrapCommand(() => ipcCommands.agentGetUsageDashboard(query ?? null)),
);

export const getThreadUsageSummary = bindCommand(
  "getThreadUsageSummary",
  (threadId) =>
    unwrapCommand(() => ipcCommands.agentGetThreadUsageSummary(threadId)),
);

export const getRuntimeStatus = bindCommand("getRuntimeStatus", () =>
  unwrapCommand(() => ipcCommands.agentGetRuntimeStatus()),
);

export const subscribeRuntimeQuotaUpdated = bindCommand(
  "subscribeRuntimeQuotaUpdated",
  (onUpdate) => listenEvent(RUNTIME_QUOTA_UPDATED_EVENT, onUpdate),
);

export const resetUsageStats = bindCommand("resetUsageStats", () =>
  unwrapCommand(() => ipcCommands.agentResetUsageStats()),
);

export const syncModelPricing = bindCommand("syncModelPricing", () =>
  unwrapCommand(() => ipcCommands.agentSyncModelPricing()),
);
