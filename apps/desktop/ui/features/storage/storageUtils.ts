/**
 * Formatting helpers for database snapshots and owned-data actions.
 */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { formatByteSize } from "@/lib/format";

// Formats a byte count using binary IEC units (B, KiB, MiB, GiB) for database snapshots and data actions.
export function formatStorageBytes(bytes: number): string {
  return formatByteSize(bytes);
}

// Formats a database snapshot creation timestamp concisely using the user's locale.
export function formatSnapshotTimestamp(createdAtMs: number): string {
  try {
    return new Date(createdAtMs).toLocaleString();
  } catch {
    return String(createdAtMs);
  }
}

// Counts total active exit-barrier items blocking silent shutdown before restore or cleanup.
export function countPendingExitBarrierItems(
  summary: RuntimeExitSummary | null,
): number {
  if (!summary) return 0;
  return (
    summary.activeTurns.length +
    summary.pendingInteractions.length +
    (summary.activeWorktreeCreations?.length ?? 0) +
    (summary.activeCheckpointRestores?.length ?? 0) +
    summary.activeGitDeliveries.length +
    summary.activeCompactions.length +
    (summary.activeTerminals?.length ?? 0) +
    (summary.activeLocalGitWrites?.length ?? 0) +
    (summary.activeMcpToolCalls?.length ?? 0) +
    (summary.activeInstallerTasks?.length ?? 0)
  );
}
