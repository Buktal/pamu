/**
 * Formatting helpers for database snapshots and owned-data actions.
 */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { formatByteSize } from "@/lib/format";

// Formats a byte count using binary IEC units (B, KiB, MiB, GiB) for database snapshots and data actions.
export function formatStorageBytes(bytes: number): string {
  return formatByteSize(bytes);
}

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
    summary.activeMcpToolCalls.length +
    summary.activeInstallerTasks.length
  );
}
