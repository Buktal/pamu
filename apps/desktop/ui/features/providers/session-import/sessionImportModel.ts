/**
 * Pure domain helpers for the Native Session Import wizard:
 * eligible Provider instance filtering, time-range & keyword filtering, short session ID
 * formatting, pagination deduplication, multi-select eligibility rules, and batch report helpers.
 */

import type {
  ImportNativeSessionItem,
  ImportNativeSessionOutcome,
  ImportNativeSessionsResult,
  NativeSessionImportCandidate,
} from "@pamu/contracts";
import type { ProviderInstanceSummary } from "@/lib/providerDescriptors";

export type SessionImportScope = "current" | "all";
export type SessionImportTimeRange = "all" | "24h" | "7d" | "30d";

export interface SessionImportFilterOptions {
  timeRange: SessionImportTimeRange;
  keyword: string;
  nowMs?: number;
}

const MS_PER_HOUR = 3_600_000;
const TIME_RANGE_WINDOW_MS: Readonly<
  Record<Exclude<SessionImportTimeRange, "all">, number>
> = {
  "24h": 24 * MS_PER_HOUR,
  "7d": 7 * 24 * MS_PER_HOUR,
  "30d": 30 * 24 * MS_PER_HOUR,
};

// Filters enabled Provider instances down to those that advertise `listNativeSessions` capability.
export function filterEligibleImportInstances<
  T extends ProviderInstanceSummary,
>(instances: readonly T[]): T[] {
  return instances.filter(
    (entry) => entry.instance.enabled && entry.capabilities.listNativeSessions,
  );
}

// Formats a potentially long native session identifier into a compact display handle.
export function formatShortNativeSessionId(nativeSession: string): string {
  const trimmed = nativeSession.trim();
  if (trimmed.length <= 14) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

// Returns true when a discovered candidate is actively locked by a live external CLI process.
export function isCandidateExternallyLocked(
  candidate: NativeSessionImportCandidate,
): boolean {
  return candidate.externalLock.status === "held";
}

// Extracts the external process PID when a candidate is externally locked.
export function getCandidateExternalLockPid(
  candidate: NativeSessionImportCandidate,
): number | null {
  return candidate.externalLock.status === "held"
    ? candidate.externalLock.pid
    : null;
}

// Returns true when a candidate can be checkbox-selected for standard multi-select batch import.
export function isCandidateDirectlySelectable(
  candidate: NativeSessionImportCandidate,
): boolean {
  return (
    candidate.existingThreadId === null &&
    !isCandidateExternallyLocked(candidate)
  );
}

// Applies time-range and case-insensitive keyword filtering across discovered native sessions.
export function filterNativeSessionCandidates(
  sessions: readonly NativeSessionImportCandidate[],
  options: SessionImportFilterOptions,
): NativeSessionImportCandidate[] {
  const nowMs = options.nowMs ?? Date.now();
  const windowMs =
    options.timeRange === "all"
      ? null
      : TIME_RANGE_WINDOW_MS[options.timeRange];
  const query = options.keyword.trim().toLowerCase();

  return sessions.filter((candidate) => {
    if (windowMs !== null) {
      const ts = candidate.updatedAt ?? candidate.createdAt;
      if (ts === null || nowMs - ts > windowMs) {
        return false;
      }
    }
    if (query.length === 0) return true;
    const haystack = [
      candidate.title ?? "",
      candidate.preview ?? "",
      candidate.nativeSession,
      candidate.workspacePath ?? "",
      candidate.modelId ?? "",
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(query);
  });
}

// Appends a newly fetched page of candidates while deduplicating by `nativeSession` in display order.
export function mergeNativeSessionPages(
  existing: readonly NativeSessionImportCandidate[],
  incoming: readonly NativeSessionImportCandidate[],
): NativeSessionImportCandidate[] {
  const seen = new Set(existing.map((item) => item.nativeSession));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.nativeSession)) {
      seen.add(item.nativeSession);
      merged.push(item);
    }
  }
  return merged;
}

// Resolves a human-readable candidate display title falling back to preview first line or short ID.
export function resolveCandidateDisplayTitle(
  candidate: NativeSessionImportCandidate,
  untitledFallback: string,
): string {
  const title = candidate.title?.trim();
  if (title && title.length > 0) return title;
  const previewLine = candidate.preview
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (previewLine) {
    return previewLine.length > 84
      ? `${previewLine.slice(0, 84)}…`
      : previewLine;
  }
  return untitledFallback;
}

// Builds ordered `ImportNativeSessionItem` payloads for selected candidates using explicit workspace scoping.
export function buildBatchImportItems(params: {
  candidates: readonly NativeSessionImportCandidate[];
  selectedIds: ReadonlySet<string>;
  scopedWorkspaceId: string | null;
  scopedWorkspacePath: string | null;
  scope: SessionImportScope;
}): ImportNativeSessionItem[] {
  const items: ImportNativeSessionItem[] = [];
  for (const candidate of params.candidates) {
    if (!params.selectedIds.has(candidate.nativeSession)) continue;
    if (!isCandidateDirectlySelectable(candidate)) continue;
    const workspaceId =
      params.scope === "current" && params.scopedWorkspaceId
        ? params.scopedWorkspaceId
        : null;
    const workspacePath =
      candidate.workspacePath ??
      (params.scope === "current" ? params.scopedWorkspacePath : null);
    items.push({
      nativeSession: candidate.nativeSession,
      workspaceId,
      workspacePath,
      importAsCopy: false,
    });
  }
  return items;
}

// Resolves the navigable Pamu thread identifier from a single batch import outcome when available.
export function getOutcomeNavigableThreadId(
  outcome: ImportNativeSessionOutcome,
): string | null {
  if (outcome.thread) return outcome.thread.id;
  if (outcome.existingThreadId) return outcome.existingThreadId;
  return null;
}

// Resolves the workspace ID associated with an outcome's newly created thread if present.
export function getOutcomeWorkspaceId(
  outcome: ImportNativeSessionOutcome,
): string | null {
  return outcome.thread?.workspaceId ?? null;
}

// Summarizes whether any outcome in a batch produced newly imported threads requiring sidebar refresh.
export function hasImportedThreadsInReport(
  report: ImportNativeSessionsResult | null,
): boolean {
  return report !== null && report.importedCount > 0;
}
