/**
 * Sidebar relative-time clock re-exports backed by `@/lib/clock` plus running-session
 * timestamp freshness resolution for `SidebarThreadRow`.
 */

import type { ThreadLiveStatus } from "@/state";

export { createRelativeTimeClock, useRelativeTimeNow } from "@/lib/clock";

// Resolves the effective timestamp rendered for a sidebar thread row, keeping actively running sessions fresh.
export function resolveSidebarThreadTimestamp(
  updatedAt: number,
  liveStatus: ThreadLiveStatus,
  nowMs: number,
): number {
  if (liveStatus === "running") {
    return Math.max(updatedAt, nowMs);
  }
  return updatedAt;
}
