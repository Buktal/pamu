/**
 * Helper utilities for database snapshots and owned-data actions.
 */
import type { RuntimeExitSummary } from "@pamu/contracts";

// Counts total active exit-barrier items blocking silent shutdown before restore or cleanup.
export function countPendingExitBarrierItems(
  summary: RuntimeExitSummary | null,
): number {
  if (!summary) return 0;
  return (
    summary.activeTurns.length +
    summary.pendingInteractions.length +
    summary.activeWorktreeCreations.length +
    summary.activeCheckpointRestores.length +
    summary.activeGitDeliveries.length +
    summary.activeCompactions.length +
    summary.activeTerminals.length +
    summary.activeLocalGitWrites.length +
    (summary.activeScheduledPreTurns?.length ?? 0)
  );
}
