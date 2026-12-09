/**
 * Pure formatting and classification helpers for local history storage quota UI.
 * Consumes single-source thresholds from `@pamu/contracts` and structured `CommandFailureCode` checks.
 */
import {
  DEFAULT_HISTORY_QUOTA_BYTES,
  DEFAULT_WARNING_THRESHOLD_PERCENT,
  type RuntimeExitSummary,
  type StorageQuotaStatus,
} from "@pamu/contracts";
import { hasCommandFailureCode } from "@/agent/errors";
import { formatByteSize } from "@/lib/format";

export { DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT };

// Formats a byte count using binary IEC units (B, KiB, MiB, GiB) for quota banners and storage cards.
export function formatStorageBytes(bytes: number): string {
  return formatByteSize(bytes);
}

// Computes a clamped 0..100 usage percentage (1 decimal precision) from a storage quota snapshot.
export function computeStorageUsagePercent(status: StorageQuotaStatus): number {
  const ratio = Number.isFinite(status.usageRatio) ? status.usageRatio : 0;
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(clamped * 1000) / 10;
}

// Detects whether a surfaced runtime error originated from the read-only storage quota gate.
export function isStorageQuotaExceededError(error: unknown): boolean {
  return hasCommandFailureCode(error, "storage_quota_exceeded");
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
    summary.unsavedFiles.length +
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
