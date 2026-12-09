/**
 * Usage telemetry, dynamic model pricing sync, local reset, and runtime status entry points
 * bound to `desktopTransport`.
 */
import { desktopTransport } from "./desktop";

export const {
  getUsageDashboard,
  getThreadUsageSummary,
  getRuntimeStatus,
  resetUsageStats,
  syncModelPricing,
} = desktopTransport;
