/**
 * Pure formatting and grouping utilities for recent workspaces and their bound threads.
 * Kept React-free so sidebar filtering, grouping, and recency formatting remain directly testable.
 */
import {
  MAX_THREAD_TITLE_CHARS,
  type Thread,
  type Workspace,
} from "@pamu/contracts";

/** Number of unpinned threads shown by default per workspace before rendering the "Show more" control. */
export const DEFAULT_VISIBLE_UNPINNED_THREADS = 10;

/** Incremental number of additional unpinned threads revealed per "Show more" click. */
export const SHOW_MORE_THREADS_STEP = 10;

const PROVIDER_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
};

export interface WorkspaceThreadGroup {
  workspace: Workspace;
  threads: Thread[];
}

export interface GroupedWorkspaceView {
  groups: WorkspaceThreadGroup[];
  unmatchedThreads: Thread[];
}

// Normalizes a workspace path for fallback matching when a thread predates `workspaceId`.
function normalizePathForMatch(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

// Returns a clean short display name for any thread's bound provider identifier.
export function providerDisplayLabel(providerId: string): string {
  return PROVIDER_DISPLAY_LABELS[providerId] ?? providerId;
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
  const pinned: Thread[] = [];
  const unpinned: Thread[] = [];
  for (const thread of threads) {
    if (thread.pinnedAt !== null) {
      pinned.push(thread);
    } else {
      unpinned.push(thread);
    }
  }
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
  const removedPathKey = normalizePathForMatch(removedThread.workspace);
  const sameWorkspace = sortWorkspaceThreads(
    threads.filter((thread) => {
      if (thread.archivedAt !== null) return false;
      if (removedThread.workspaceId && thread.workspaceId) {
        return thread.workspaceId === removedThread.workspaceId;
      }
      return normalizePathForMatch(thread.workspace) === removedPathKey;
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

// Groups active (non-archived) threads under their owning workspace, preserving pinned-first order and search filtering.
export function groupThreadsByWorkspace(
  workspaces: readonly Workspace[],
  threads: readonly Thread[],
  rawFilter: string,
): GroupedWorkspaceView {
  const query = rawFilter.trim().toLowerCase();
  const threadsByWorkspaceId = new Map<string, Thread[]>();
  const workspaceIdByPath = new Map<string, string>();
  for (const workspace of workspaces) {
    threadsByWorkspaceId.set(workspace.id, []);
    workspaceIdByPath.set(normalizePathForMatch(workspace.path), workspace.id);
  }

  const unmatchedThreads: Thread[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const ownerId =
      (thread.workspaceId && threadsByWorkspaceId.has(thread.workspaceId)
        ? thread.workspaceId
        : null) ??
      workspaceIdByPath.get(normalizePathForMatch(thread.workspace));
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
    if (!query) {
      groups.push({ workspace, threads: owned });
      continue;
    }
    const workspaceMatches = workspaceMatchesQuery(workspace, query);
    const matchingThreads = workspaceMatches
      ? owned
      : owned.filter((thread) => threadMatchesQuery(thread, query));
    if (workspaceMatches || matchingThreads.length > 0) {
      groups.push({ workspace, threads: matchingThreads });
    }
  }

  return {
    groups,
    unmatchedThreads: sortWorkspaceThreads(unmatchedThreads),
  };
}

// Checks whether a workspace's name, path, or Git branch matches the normalized search query.
function workspaceMatchesQuery(workspace: Workspace, query: string): boolean {
  return (
    workspace.name.toLowerCase().includes(query) ||
    workspace.path.toLowerCase().includes(query) ||
    (workspace.gitBranch?.toLowerCase().includes(query) ?? false)
  );
}

// Checks whether a thread's title, provider, or workspace path matches the normalized search query.
function threadMatchesQuery(thread: Thread, query: string): boolean {
  return (
    (thread.title?.toLowerCase().includes(query) ?? false) ||
    thread.provider.provider.toLowerCase().includes(query) ||
    providerDisplayLabel(thread.provider.provider)
      .toLowerCase()
      .includes(query) ||
    thread.workspace.toLowerCase().includes(query)
  );
}

// Collects workspace IDs that own at least one archived thread (matching by workspaceId or normalized path fallback).
export function collectArchivedWorkspaceIds(
  workspaces: readonly Workspace[],
  archivedThreads: readonly Thread[],
): Set<string> {
  const workspaceIdByPath = new Map<string, string>();
  const validWorkspaceIds = new Set<string>();
  for (const workspace of workspaces) {
    validWorkspaceIds.add(workspace.id);
    workspaceIdByPath.set(normalizePathForMatch(workspace.path), workspace.id);
  }
  const ownedIds = new Set<string>();
  for (const thread of archivedThreads) {
    if (thread.archivedAt === null) continue;
    const ownerId =
      (thread.workspaceId && validWorkspaceIds.has(thread.workspaceId)
        ? thread.workspaceId
        : null) ??
      workspaceIdByPath.get(normalizePathForMatch(thread.workspace));
    if (ownerId) {
      ownedIds.add(ownerId);
    }
  }
  return ownedIds;
}

// Returns whether a workspace can be removed directly from the sidebar (no active or archived threads bound to it).
export function canRemoveWorkspace(
  activeThreadCount: number,
  hasArchivedThreads: boolean,
): boolean {
  return activeThreadCount === 0 && !hasArchivedThreads;
}

// Formats a compact relative timestamp (e.g. "刚刚", "5分", "2小时", "3天").
export function formatRelativeTime(
  timestampMs: number,
  locale: string,
  nowMs: number = Date.now(),
): string {
  const isChinese = locale.toLowerCase().startsWith("zh");
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return isChinese ? "刚刚" : "now";
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSeconds < 60) {
    return isChinese ? "刚刚" : "now";
  }
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) {
    return isChinese ? `${minutes}分` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return isChinese ? `${hours}小时` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return isChinese ? `${days}天` : `${days}d`;
  }
  const months = Math.floor(days / 30);
  return isChinese ? `${months}月` : `${months}mo`;
}

// Shortens long filesystem paths from the middle so drive/root and leaf folder remain visible.
export function truncatePathMiddle(path: string, maxLength = 42): string {
  if (path.length <= maxLength || maxLength < 10) {
    return path;
  }
  const head = Math.ceil((maxLength - 1) * 0.4);
  const tail = maxLength - 1 - head;
  return `${path.slice(0, head)}…${path.slice(path.length - tail)}`;
}
