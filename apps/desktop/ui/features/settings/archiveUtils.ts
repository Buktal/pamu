/**
 * Pure grouping, filtering, and timestamp formatting utilities for Archive Management.
 * Kept React-free so workspace grouping, sorting, and option derivation stay directly unit-testable.
 */
import type { ArchivedThreadSort, Thread, Workspace } from "@pamu/contracts";
import { extractPathBasename } from "@/features/workspaces";

export interface ArchiveWorkspaceGroup {
  key: string;
  workspaceId: string | null;
  workspaceName: string;
  workspacePath: string;
  workspaceAvailable: boolean;
  threads: Thread[];
}

export interface ArchiveWorkspaceOption {
  id: string;
  name: string;
  available: boolean;
  count: number;
}

// Normalizes a workspace path for case-insensitive fallback matching across Windows and Unix paths.
function normalizePathKey(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

// Returns the comparison timestamp for an archived thread under the active sort mode.
function sortTimestamp(thread: Thread, sort: ArchivedThreadSort): number {
  return sort === "createdAt" ? thread.createdAt : thread.updatedAt;
}

// Sorts archived threads by the active sort criterion descending, breaking ties by archivedAt descending.
function compareArchivedThreads(
  a: Thread,
  b: Thread,
  sort: ArchivedThreadSort,
): number {
  const diff = sortTimestamp(b, sort) - sortTimestamp(a, sort);
  if (diff !== 0) return diff;
  return (b.archivedAt ?? 0) - (a.archivedAt ?? 0);
}

// Groups archived threads by owning workspace, sorting both rows and groups by the active sort mode.
export function groupArchivedThreadsByWorkspace(
  workspaces: readonly Workspace[],
  archivedThreads: readonly Thread[],
  sort: ArchivedThreadSort,
): ArchiveWorkspaceGroup[] {
  const workspaceById = new Map<string, Workspace>();
  const workspaceByPath = new Map<string, Workspace>();
  for (const workspace of workspaces) {
    workspaceById.set(workspace.id, workspace);
    workspaceByPath.set(normalizePathKey(workspace.path), workspace);
  }

  const groupsByKey = new Map<string, ArchiveWorkspaceGroup>();
  for (const thread of archivedThreads) {
    const matchedWorkspace =
      (thread.workspaceId
        ? workspaceById.get(thread.workspaceId)
        : undefined) ?? workspaceByPath.get(normalizePathKey(thread.workspace));

    const key = matchedWorkspace
      ? `ws:${matchedWorkspace.id}`
      : `path:${normalizePathKey(thread.workspace)}`;

    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        workspaceId: matchedWorkspace?.id ?? thread.workspaceId,
        workspaceName:
          matchedWorkspace?.name ?? extractPathBasename(thread.workspace),
        workspacePath: matchedWorkspace?.path ?? thread.workspace,
        workspaceAvailable: matchedWorkspace?.available ?? false,
        threads: [],
      };
      groupsByKey.set(key, group);
    }
    group.threads.push(thread);
  }

  const groups = Array.from(groupsByKey.values());
  for (const group of groups) {
    group.threads.sort((a, b) => compareArchivedThreads(a, b, sort));
  }

  groups.sort((a, b) => {
    const aHead = a.threads[0];
    const bHead = b.threads[0];
    if (!aHead || !bHead) return 0;
    return compareArchivedThreads(aHead, bHead, sort);
  });

  return groups;
}

// Derives unique registered workspace filter options with archived thread counts.
export function buildArchiveWorkspaceOptions(
  workspaces: readonly Workspace[],
  archivedThreads: readonly Thread[],
): ArchiveWorkspaceOption[] {
  const counts = new Map<string, number>();
  const workspaceByPath = new Map<string, string>();
  for (const workspace of workspaces) {
    workspaceByPath.set(normalizePathKey(workspace.path), workspace.id);
  }

  for (const thread of archivedThreads) {
    const ownerId =
      thread.workspaceId ??
      workspaceByPath.get(normalizePathKey(thread.workspace));
    if (!ownerId) continue;
    counts.set(ownerId, (counts.get(ownerId) ?? 0) + 1);
  }

  const options: ArchiveWorkspaceOption[] = [];
  for (const workspace of workspaces) {
    const count = counts.get(workspace.id) ?? 0;
    if (count > 0) {
      options.push({
        id: workspace.id,
        name: workspace.name,
        available: workspace.available,
        count,
      });
    }
  }

  options.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.name.localeCompare(b.name);
  });
  return options;
}

// Resets a stale workspace filter back to "all" once that workspace has no remaining archived threads.
export function resolveArchiveWorkspaceFilter(
  currentFilter: string,
  options: readonly ArchiveWorkspaceOption[],
): string {
  if (currentFilter === "all") return "all";
  return options.some((option) => option.id === currentFilter)
    ? currentFilter
    : "all";
}

// Forces archive workspace groups open while searching or filtering so matching threads remain immediately visible.
export function isArchiveGroupExpanded(
  expanded: boolean,
  isFiltered: boolean,
): boolean {
  return isFiltered || expanded;
}

// Formats an archive list timestamp for display using Intl.DateTimeFormat with safe fallback.
export function formatArchiveTimestamp(
  timestampMs: number,
  locale: string,
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestampMs));
}
