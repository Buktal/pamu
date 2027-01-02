/**
 * Pure formatting and grouping utilities for recent workspaces and their bound threads.
 * Kept React-free so sidebar filtering, grouping, and recency formatting remain directly testable.
 */
import {
  MAX_THREAD_TAG_CHARS,
  MAX_THREAD_TITLE_CHARS,
  type Thread,
  type Workspace,
} from "@pamu/contracts";
import { partition } from "es-toolkit";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import { fuzzyMatchText } from "@/lib/fuzzyFilter";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import type { ThreadLiveStatus } from "@/state";

/** Number of unpinned threads shown by default per workspace before rendering the "Show more" control. */
export const DEFAULT_VISIBLE_UNPINNED_THREADS = 10;

/** Incremental number of additional unpinned threads revealed per "Show more" click. */
export const SHOW_MORE_THREADS_STEP = 10;

export type SidebarStatusFilter =
  "all" | "running" | "waiting" | "unread" | "pinned";

export interface SidebarThreadFilterOptions {
  status?: SidebarStatusFilter;
  tag?: string | null;
  resolveLiveStatus?: (threadId: string) => ThreadLiveStatus;
}

export interface SidebarTagSummary {
  key: string;
  label: string;
  count: number;
}

export interface WorkspaceThreadGroup {
  workspace: Workspace;
  threads: Thread[];
}

export interface GroupedWorkspaceView {
  groups: WorkspaceThreadGroup[];
  unmatchedThreads: Thread[];
}

// Normalizes a user-entered tag string (strips leading #, trims/collapses whitespace, enforces max length).
export function normalizeThreadTagInput(raw: string): string | null {
  const collapsed = raw.trim().replace(/^#+/, "").trim().replace(/\s+/g, " ");
  if (
    collapsed.length === 0 ||
    Array.from(collapsed).length > MAX_THREAD_TAG_CHARS
  ) {
    return null;
  }
  return collapsed;
}

// Collects distinct case-insensitive tags across active (non-archived) threads sorted by usage count then label.
export function collectSidebarTags(
  threads: readonly Thread[],
): SidebarTagSummary[] {
  const counts = new Map<string, SidebarTagSummary>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const seenOnThread = new Set<string>();
    for (const rawTag of thread.tags ?? []) {
      const normalized = normalizeThreadTagInput(rawTag);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seenOnThread.has(key)) continue;
      seenOnThread.add(key);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { key, label: normalized, count: 1 });
      }
    }
  }
  return Array.from(counts.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.label.localeCompare(b.label);
  });
}

// Returns whether a single thread satisfies the active sidebar status and tag filters.
export function matchesSidebarThreadFilter(
  thread: Thread,
  options?: SidebarThreadFilterOptions,
): boolean {
  if (!options) return true;
  const status = options.status ?? "all";
  if (status !== "all") {
    if (status === "pinned") {
      if (thread.pinnedAt === null) return false;
    } else {
      const liveStatus = options.resolveLiveStatus?.(thread.id) ?? "idle";
      if (status === "running" && liveStatus !== "running") return false;
      if (status === "waiting" && liveStatus !== "pending-approval") {
        return false;
      }
      if (
        status === "unread" &&
        liveStatus !== "unread-complete" &&
        liveStatus !== "unread-failed"
      ) {
        return false;
      }
    }
  }
  const tagFilter = options.tag?.trim().toLowerCase() ?? "";
  if (tagFilter.length > 0) {
    const tags = thread.tags ?? [];
    if (!tags.some((tag) => tag.trim().toLowerCase() === tagFilter)) {
      return false;
    }
  }
  return true;
}

// Sorts active threads pinned-first (most recently pinned first), then by most recently updated.
export function sortWorkspaceThreads(threads: readonly Thread[]): Thread[] {
  return [...threads].sort((a, b) => {
    const aPinned = a.pinnedAt !== null;
    const bPinned = b.pinnedAt !== null;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (
      a.pinnedAt !== null &&
      b.pinnedAt !== null &&
      a.pinnedAt !== b.pinnedAt
    ) {
      return b.pinnedAt - a.pinnedAt;
    }
    return b.updatedAt - a.updatedAt;
  });
}

// Returns all pinned threads plus up to `unpinnedLimit` unpinned threads (or all when filtering).
export function sliceVisibleWorkspaceThreads(
  threads: readonly Thread[],
  unpinnedLimit: number,
  showAll: boolean,
): { visible: Thread[]; remainingCount: number } {
  if (showAll) {
    return { visible: [...threads], remainingCount: 0 };
  }
  const [pinned, unpinned] = partition(
    threads,
    (thread) => thread.pinnedAt !== null,
  );
  const boundedLimit = Math.max(0, unpinnedLimit);
  const visibleUnpinned = unpinned.slice(0, boundedLimit);
  return {
    visible: [...pinned, ...visibleUnpinned],
    remainingCount: Math.max(0, unpinned.length - visibleUnpinned.length),
  };
}

// Selects the next active thread in the same workspace after removing `removedThread`, or null to return to Home.
export function selectNextActiveThreadAfterRemoval(
  threads: readonly Thread[],
  removedThread: Thread,
): { nextThreadId: string | null; workspaceId: string | null } {
  const removedPathKey = normalizeExecutionRootPathKey(removedThread.workspace);
  const sameWorkspace = sortWorkspaceThreads(
    threads.filter((thread) => {
      if (thread.archivedAt !== null) return false;
      if (removedThread.workspaceId && thread.workspaceId) {
        return thread.workspaceId === removedThread.workspaceId;
      }
      return normalizeExecutionRootPathKey(thread.workspace) === removedPathKey;
    }),
  );
  const removedIndex = sameWorkspace.findIndex(
    (thread) => thread.id === removedThread.id,
  );
  const remaining = sameWorkspace.filter(
    (thread) => thread.id !== removedThread.id,
  );
  if (remaining.length === 0) {
    return { nextThreadId: null, workspaceId: removedThread.workspaceId };
  }
  const targetIndex =
    removedIndex >= 0 ? Math.min(removedIndex, remaining.length - 1) : 0;
  const next = remaining[targetIndex] ?? null;
  return {
    nextThreadId: next?.id ?? null,
    workspaceId: next?.workspaceId ?? removedThread.workspaceId,
  };
}

// Trims and validates a user-entered manual thread title against the 120-character limit.
export function validateThreadTitleInput(
  raw: string,
): { ok: true; title: string } | { ok: false; reason: "empty" | "too-long" } {
  const normalized = raw.replace(/[\r\n]+/g, " ").trim();
  if (normalized.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (Array.from(normalized).length > MAX_THREAD_TITLE_CHARS) {
    return { ok: false, reason: "too-long" };
  }
  return { ok: true, title: normalized };
}

// Groups active (non-archived) threads under their owning workspace, preserving pinned-first order and search/status/tag filtering.
export function groupThreadsByWorkspace(
  workspaces: readonly Workspace[],
  threads: readonly Thread[],
  rawFilter: string,
  filterOptions?: SidebarThreadFilterOptions,
): GroupedWorkspaceView {
  const query = rawFilter.trim().toLowerCase();
  const hasStructuredFilter = Boolean(
    (filterOptions?.status && filterOptions.status !== "all") ||
      (filterOptions?.tag && filterOptions.tag.trim().length > 0),
  );
  const threadsByWorkspaceId = new Map<string, Thread[]>();
  const workspaceIdByPath = new Map<string, string>();
  for (const workspace of workspaces) {
    threadsByWorkspaceId.set(workspace.id, []);
    workspaceIdByPath.set(
      normalizeExecutionRootPathKey(workspace.path),
      workspace.id,
    );
  }

  const unmatchedThreads: Thread[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    if (
      hasStructuredFilter &&
      !matchesSidebarThreadFilter(thread, filterOptions)
    ) {
      continue;
    }
    const ownerId =
      (thread.workspaceId && threadsByWorkspaceId.has(thread.workspaceId)
        ? thread.workspaceId
        : null) ??
      workspaceIdByPath.get(normalizeExecutionRootPathKey(thread.workspace));
    if (ownerId) {
      threadsByWorkspaceId.get(ownerId)?.push(thread);
    } else if (!query || threadMatchesQuery(thread, query)) {
      unmatchedThreads.push(thread);
    }
  }

  const groups: WorkspaceThreadGroup[] = [];
  for (const workspace of workspaces) {
    const owned = sortWorkspaceThreads(
      threadsByWorkspaceId.get(workspace.id) ?? [],
    );
    if (!query && !hasStructuredFilter) {
      groups.push({ workspace, threads: owned });
      continue;
    }
    if (!query) {
      if (owned.length > 0) {
        groups.push({ workspace, threads: owned });
      }
      continue;
    }
    const workspaceMatches = workspaceMatchesQuery(workspace, query);
    const matchingThreads = workspaceMatches
      ? owned
      : owned.filter((thread) => threadMatchesQuery(thread, query));
    if (
      (workspaceMatches && !hasStructuredFilter) ||
      matchingThreads.length > 0
    ) {
      groups.push({ workspace, threads: matchingThreads });
    }
  }

  return {
    groups,
    unmatchedThreads: sortWorkspaceThreads(unmatchedThreads),
  };
}

// Checks whether a workspace's name, path, or Git branch matches the search query.
function workspaceMatchesQuery(workspace: Workspace, query: string): boolean {
  return fuzzyMatchText(
    `${workspace.name} ${workspace.path} ${workspace.gitBranch ?? ""}`,
    query,
  );
}

// Checks whether a thread's title, provider, tags, or workspace path matches the search query.
function threadMatchesQuery(thread: Thread, query: string): boolean {
  const tagsText = (thread.tags ?? []).join(" ");
  return fuzzyMatchText(
    `${thread.title ?? ""} ${thread.provider.provider} ${providerDisplayLabel(thread.provider.provider)} ${tagsText} ${thread.workspace}`,
    query,
  );
}

// Computes the next workspace ID order after shifting `workspaceId` by `offset` positions, or null if unchanged.
export function moveWorkspaceByOffset(
  workspaceIds: readonly string[],
  workspaceId: string,
  offset: -1 | 1,
): string[] | null {
  const fromIndex = workspaceIds.indexOf(workspaceId);
  if (fromIndex < 0) return null;
  const toIndex = fromIndex + offset;
  if (toIndex < 0 || toIndex >= workspaceIds.length) return null;
  const next = [...workspaceIds];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return null;
  next.splice(toIndex, 0, moved);
  return next;
}
