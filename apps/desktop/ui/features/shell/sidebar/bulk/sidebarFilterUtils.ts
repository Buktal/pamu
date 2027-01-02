/**
 * Pure filtering, tag normalization, and multi-select range utilities for the workspace sidebar.
 */

import {
  MAX_THREAD_TAG_CHARS,
  type Thread,
  type Workspace,
} from "@pamu/contracts";
import type { ThreadLiveStatus } from "@/state";

export type SidebarStatusFilter =
  "all" | "running" | "waiting" | "unread" | "pinned";

export interface SidebarWorkspaceGroupData {
  workspace: Workspace;
  threads: Thread[];
}

export interface SidebarTagSummary {
  key: string;
  label: string;
  count: number;
}

// Trims leading/trailing whitespace and optional `#` prefix, returning null when empty or exceeding the 32-char limit.
export function normalizeThreadTagInput(raw: string): string | null {
  const trimmed = raw.trim().replace(/^#+/, "").trim();
  if (!trimmed) return null;
  if ([...trimmed].length > MAX_THREAD_TAG_CHARS) return null;
  return trimmed;
}

// Case-insensitively deduplicates a list of raw tag inputs while preserving first-seen display casing.
export function deduplicateThreadTags(rawTags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTags) {
    const normalized = normalizeThreadTagInput(raw);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

// Collects distinct tags across all active sidebar threads sorted by frequency desc, then label asc.
export function collectSidebarTags(
  threads: readonly Thread[],
): SidebarTagSummary[] {
  const counts = new Map<string, SidebarTagSummary>();
  for (const thread of threads) {
    const seenOnThread = new Set<string>();
    for (const rawTag of thread.tags ?? []) {
      const label = normalizeThreadTagInput(rawTag);
      if (!label) continue;
      const key = label.toLowerCase();
      if (seenOnThread.has(key)) continue;
      seenOnThread.add(key);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { key, label, count: 1 });
      }
    }
  }
  return [...counts.values()].sort((a, b) =>
    b.count !== a.count ? b.count - a.count : a.label.localeCompare(b.label),
  );
}

// Evaluates whether a single thread satisfies the active sidebar status and tag filters.
export function matchesSidebarFilters(
  thread: Thread,
  liveStatus: ThreadLiveStatus,
  statusFilter: SidebarStatusFilter,
  selectedTagKeys: ReadonlySet<string>,
): boolean {
  switch (statusFilter) {
    case "running":
      if (liveStatus !== "running") return false;
      break;
    case "waiting":
      if (liveStatus !== "pending-approval") return false;
      break;
    case "unread":
      if (liveStatus !== "unread-complete" && liveStatus !== "unread-failed") {
        return false;
      }
      break;
    case "pinned":
      if (thread.pinnedAt === null) return false;
      break;
    case "all":
      break;
  }

  if (selectedTagKeys.size === 0) return true;
  const threadTagKeys = new Set(
    (thread.tags ?? []).map((tag) => tag.trim().toLowerCase()),
  );
  for (const wantedKey of selectedTagKeys) {
    if (!threadTagKeys.has(wantedKey)) return false;
  }
  return true;
}

// Filters workspace groups by status and tag criteria, omitting empty groups when any filter is active.
export function filterSidebarWorkspaceGroups(
  groups: readonly SidebarWorkspaceGroupData[],
  resolveStatus: (threadId: string) => ThreadLiveStatus,
  statusFilter: SidebarStatusFilter,
  selectedTagKeys: ReadonlySet<string>,
): SidebarWorkspaceGroupData[] {
  const hasFilter = statusFilter !== "all" || selectedTagKeys.size > 0;
  if (!hasFilter) return [...groups];
  const filtered: SidebarWorkspaceGroupData[] = [];
  for (const group of groups) {
    const matchingThreads = group.threads.filter((thread) =>
      matchesSidebarFilters(
        thread,
        resolveStatus(thread.id),
        statusFilter,
        selectedTagKeys,
      ),
    );
    if (matchingThreads.length > 0) {
      filtered.push({
        workspace: group.workspace,
        threads: matchingThreads,
      });
    }
  }
  return filtered;
}

// Computes the updated selected thread ID set when toggling or Shift-range selecting within ordered visible IDs.
export function computeMultiSelectUpdate(params: {
  orderedVisibleIds: readonly string[];
  currentSelection: ReadonlySet<string>;
  anchorId: string | null;
  targetId: string;
  shiftKey: boolean;
}): { nextSelection: Set<string>; nextAnchorId: string } {
  const { orderedVisibleIds, currentSelection, anchorId, targetId, shiftKey } =
    params;
  const nextSelection = new Set(currentSelection);

  if (shiftKey && anchorId !== null) {
    const startIdx = orderedVisibleIds.indexOf(anchorId);
    const endIdx = orderedVisibleIds.indexOf(targetId);
    if (startIdx >= 0 && endIdx >= 0) {
      const [lo, hi] =
        startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
      for (let i = lo; i <= hi; i += 1) {
        const id = orderedVisibleIds[i];
        if (id) nextSelection.add(id);
      }
      return { nextSelection, nextAnchorId: anchorId };
    }
  }

  if (nextSelection.has(targetId)) {
    nextSelection.delete(targetId);
  } else {
    nextSelection.add(targetId);
  }
  return { nextSelection, nextAnchorId: targetId };
}
