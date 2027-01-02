/**
 * Pure filtering, tag-counting, validation, and Shift-range selection helpers
 * for the workspace sidebar's status/tag filter strip and multi-select bulk actions.
 */

import type { Thread } from "@pamu/contracts";
import type { ThreadLiveStatus } from "@/state";

export type SidebarStatusFilter =
  "all" | "running" | "waiting" | "unread" | "pinned";

export const SIDEBAR_STATUS_FILTERS: readonly SidebarStatusFilter[] = [
  "all",
  "running",
  "waiting",
  "unread",
  "pinned",
];

/** Mirrors `MAX_THREAD_TAG_CHARS` in `core/runtime/src/storage/threads/tags.rs`. */
export const MAX_THREAD_TAG_CHARS = 32;

export interface SidebarTagCount {
  key: string;
  label: string;
  count: number;
}

export interface ThreadTagMembership {
  key: string;
  label: string;
  count: number;
  state: "all" | "some";
}

// Normalizes a case-insensitive lookup key for a thread tag.
export function normalizeTagKey(raw: string): string {
  return raw.trim().toLowerCase();
}

// Trims and validates a user-entered tag against the 32-character limit.
export function validateThreadTagInput(
  raw: string,
): { ok: true; tag: string } | { ok: false; reason: "empty" | "too-long" } {
  const normalized = raw.replace(/[\r\n]+/g, " ").trim();
  if (normalized.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (Array.from(normalized).length > MAX_THREAD_TAG_CHARS) {
    return { ok: false, reason: "too-long" };
  }
  return { ok: true, tag: normalized };
}

// Returns whether a thread matches the active sidebar status filter pill.
export function threadMatchesStatusFilter(
  thread: Thread,
  statusFilter: SidebarStatusFilter,
  liveStatus: ThreadLiveStatus,
): boolean {
  switch (statusFilter) {
    case "all":
      return true;
    case "running":
      return liveStatus === "running";
    case "waiting":
      return liveStatus === "pending-approval";
    case "unread":
      return liveStatus === "unread-complete" || liveStatus === "unread-failed";
    case "pinned":
      return thread.pinnedAt !== null;
  }
}

// Returns whether a thread contains all currently selected tag keys (case-insensitive).
export function threadMatchesTagFilter(
  thread: Thread,
  selectedTagKeys: ReadonlySet<string>,
): boolean {
  if (selectedTagKeys.size === 0) return true;
  const threadKeys = new Set(
    (thread.tags ?? []).map((tag) => normalizeTagKey(tag)),
  );
  for (const requiredKey of selectedTagKeys) {
    if (!threadKeys.has(requiredKey)) {
      return false;
    }
  }
  return true;
}

// Collects distinct tags across active (non-archived) threads with counts, sorted by frequency then label.
export function collectActiveTagCounts(
  threads: readonly Thread[],
): SidebarTagCount[] {
  const counts = new Map<string, SidebarTagCount>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const seenInThread = new Set<string>();
    for (const rawTag of thread.tags ?? []) {
      const label = rawTag.trim();
      if (!label) continue;
      const key = normalizeTagKey(label);
      if (seenInThread.has(key)) continue;
      seenInThread.add(key);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { key, label, count: 1 });
      }
    }
  }
  return [...counts.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.label.localeCompare(b.label);
  });
}

// Computes tag membership across one or more target threads for the tag editor modal.
export function computeTagMembership(
  threads: readonly Thread[],
): ThreadTagMembership[] {
  const total = threads.length;
  if (total === 0) return [];
  const counts = new Map<string, { label: string; count: number }>();
  for (const thread of threads) {
    const seen = new Set<string>();
    for (const rawTag of thread.tags ?? []) {
      const label = rawTag.trim();
      if (!label) continue;
      const key = normalizeTagKey(label);
      if (seen.has(key)) continue;
      seen.add(key);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { label, count: 1 });
      }
    }
  }
  return [...counts.entries()]
    .map(([key, { label, count }]) => ({
      key,
      label,
      count,
      state: count === total ? ("all" as const) : ("some" as const),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// Computes the next selection set for a click or Shift+click range selection across visible row IDs.
export function applySelectionToggle(params: {
  orderedIds: readonly string[];
  current: ReadonlySet<string>;
  anchorId: string | null;
  targetId: string;
  shiftKey: boolean;
}): { nextSelected: Set<string>; nextAnchorId: string } {
  const { orderedIds, current, anchorId, targetId, shiftKey } = params;
  const nextSelected = new Set(current);

  if (shiftKey && anchorId !== null) {
    const anchorIndex = orderedIds.indexOf(anchorId);
    const targetIndex = orderedIds.indexOf(targetId);
    if (anchorIndex >= 0 && targetIndex >= 0) {
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      for (let i = start; i <= end; i += 1) {
        const id = orderedIds[i];
        if (id !== undefined) {
          nextSelected.add(id);
        }
      }
      return { nextSelected, nextAnchorId: targetId };
    }
  }

  if (nextSelected.has(targetId)) {
    nextSelected.delete(targetId);
  } else {
    nextSelected.add(targetId);
  }
  return { nextSelected, nextAnchorId: targetId };
}
