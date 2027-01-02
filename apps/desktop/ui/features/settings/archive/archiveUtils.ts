/**
 * Pure grouping, filtering, expansion, keyboard Escape handling, and timestamp utilities
 * for Settings -> Archive Management. Kept React-free for direct unit testing.
 */
import type {
  ArchivedThreadSort,
  ArchivedWorkspaceCount,
  Thread,
  Workspace,
} from "@pamu/contracts";
import {
  extractPathBasename,
  normalizeExecutionRootPathKey,
} from "@/lib/executionRoot";
import { isImeComposing } from "@/lib/shortcuts";

export { formatArchiveTimestamp } from "@/lib/format";

/** Sentinel value selecting every workspace in Archive Management's workspace filter. */
export const ARCHIVE_WORKSPACE_FILTER_ALL = "all";

export interface ArchiveWorkspaceGroup {
  key: string;
  workspaceId: string | null;
  workspaceName: string;
  workspacePath: string;
  workspaceAvailable: boolean;
  threads: Thread[];
  totalCount: number;
}

export interface ArchiveWorkspaceOption {
  id: string;
  name: string;
  available: boolean;
  count: number;
}

export interface EscapeKeyLike {
  key: string;
  defaultPrevented: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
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

// Builds workspace lookup tables indexed by workspace ID and normalized path key.
function buildWorkspaceLookup(workspaces: readonly Workspace[]) {
  const workspaceById = new Map<string, Workspace>();
  const workspaceByPath = new Map<string, Workspace>();
  for (const workspace of workspaces) {
    workspaceById.set(workspace.id, workspace);
    workspaceByPath.set(
      normalizeExecutionRootPathKey(workspace.path),
      workspace,
    );
  }
  return { workspaceById, workspaceByPath };
}

// Resolves the canonical group key and optional matching workspace record for an archived thread.
function resolveArchiveGroupIdentity(
  thread: Thread,
  workspaceById: ReadonlyMap<string, Workspace>,
  workspaceByPath: ReadonlyMap<string, Workspace>,
): { key: string; matchedWorkspace: Workspace | undefined } {
  const matchedWorkspace =
    (thread.workspaceId ? workspaceById.get(thread.workspaceId) : undefined) ??
    workspaceByPath.get(normalizeExecutionRootPathKey(thread.workspace));
  const key = matchedWorkspace
    ? `ws:${matchedWorkspace.id}`
    : `path:${normalizeExecutionRootPathKey(thread.workspace)}`;
  return { key, matchedWorkspace };
}

// Collects unfiltered workspace group keys from SQLite per-workspace/root counts plus loaded threads.
export function collectArchiveWorkspaceGroupKeysFromCounts(
  workspaces: readonly Workspace[],
  workspaceCounts: readonly ArchivedWorkspaceCount[],
  loadedThreads: readonly Thread[],
): ReadonlySet<string> {
  const { workspaceById, workspaceByPath } = buildWorkspaceLookup(workspaces);
  const keys = new Set<string>();
  let hasAnonymousUnassignedCount = false;
  for (const entry of workspaceCounts) {
    if (entry.count <= 0) continue;
    if (entry.workspaceId) {
      const matched = workspaceById.get(entry.workspaceId);
      keys.add(`ws:${matched?.id ?? entry.workspaceId}`);
    } else if (entry.executionRootPath) {
      const normalized = normalizeExecutionRootPathKey(entry.executionRootPath);
      const matched = workspaceByPath.get(normalized);
      keys.add(matched ? `ws:${matched.id}` : `path:${normalized}`);
    } else {
      hasAnonymousUnassignedCount = true;
    }
  }
  let hasLoadedUnassigned = false;
  for (const thread of loadedThreads) {
    const identity = resolveArchiveGroupIdentity(
      thread,
      workspaceById,
      workspaceByPath,
    );
    keys.add(identity.key);
    if (!identity.matchedWorkspace && thread.workspaceId === null) {
      hasLoadedUnassigned = true;
    }
  }
  if (hasAnonymousUnassignedCount && !hasLoadedUnassigned) {
    keys.add("ws:unassigned");
  }
  return keys;
}

// Groups archived threads by owning workspace, sorting both rows and groups by the active sort mode.
export function groupArchivedThreadsByWorkspace(
  workspaces: readonly Workspace[],
  archivedThreads: readonly Thread[],
  sort: ArchivedThreadSort,
  workspaceCounts?: readonly ArchivedWorkspaceCount[],
): ArchiveWorkspaceGroup[] {
  const { workspaceById, workspaceByPath } = buildWorkspaceLookup(workspaces);
  const countByWorkspaceId = new Map<string, number>();
  const countByUnassignedPath = new Map<string, number>();
  if (workspaceCounts) {
    for (const entry of workspaceCounts) {
      if (entry.workspaceId) {
        countByWorkspaceId.set(
          entry.workspaceId,
          (countByWorkspaceId.get(entry.workspaceId) ?? 0) + entry.count,
        );
      } else if (entry.executionRootPath) {
        const normalized = normalizeExecutionRootPathKey(
          entry.executionRootPath,
        );
        const matched = workspaceByPath.get(normalized);
        if (matched) {
          countByWorkspaceId.set(
            matched.id,
            (countByWorkspaceId.get(matched.id) ?? 0) + entry.count,
          );
        } else {
          countByUnassignedPath.set(
            normalized,
            (countByUnassignedPath.get(normalized) ?? 0) + entry.count,
          );
        }
      }
    }
  }

  const groupsByKey = new Map<string, ArchiveWorkspaceGroup>();
  for (const thread of archivedThreads) {
    const { key, matchedWorkspace } = resolveArchiveGroupIdentity(
      thread,
      workspaceById,
      workspaceByPath,
    );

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
        totalCount: 0,
      };
      groupsByKey.set(key, group);
    }
    group.threads.push(thread);
  }

  const groups = Array.from(groupsByKey.values());
  for (const group of groups) {
    group.threads.sort((a, b) => compareArchivedThreads(a, b, sort));
    const reportedCount =
      group.workspaceId !== null
        ? countByWorkspaceId.get(group.workspaceId)
        : countByUnassignedPath.get(
            normalizeExecutionRootPathKey(group.workspacePath),
          );
    group.totalCount = Math.max(group.threads.length, reportedCount ?? 0);
  }

  groups.sort((a, b) => {
    const aHead = a.threads[0];
    const bHead = b.threads[0];
    if (!aHead || !bHead) return 0;
    return compareArchivedThreads(aHead, bHead, sort);
  });

  return groups;
}

// Derives unique registered workspace filter options from SQLite per-workspace/orphan archive counts.
export function buildArchiveWorkspaceOptionsFromCounts(
  workspaces: readonly Workspace[],
  workspaceCounts: readonly ArchivedWorkspaceCount[],
): ArchiveWorkspaceOption[] {
  const { workspaceByPath } = buildWorkspaceLookup(workspaces);
  const counts = new Map<string, number>();
  for (const entry of workspaceCounts) {
    if (entry.count <= 0) continue;
    if (entry.workspaceId) {
      counts.set(
        entry.workspaceId,
        (counts.get(entry.workspaceId) ?? 0) + entry.count,
      );
    } else if (entry.executionRootPath) {
      const matched = workspaceByPath.get(
        normalizeExecutionRootPathKey(entry.executionRootPath),
      );
      if (matched) {
        counts.set(matched.id, (counts.get(matched.id) ?? 0) + entry.count);
      }
    }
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

// Resets a stale workspace filter back to `ARCHIVE_WORKSPACE_FILTER_ALL` once that workspace has no remaining archived threads.
export function resolveArchiveWorkspaceFilter(
  currentFilter: string,
  options: readonly ArchiveWorkspaceOption[],
): string {
  if (currentFilter === ARCHIVE_WORKSPACE_FILTER_ALL) {
    return ARCHIVE_WORKSPACE_FILTER_ALL;
  }
  return options.some((option) => option.id === currentFilter)
    ? currentFilter
    : ARCHIVE_WORKSPACE_FILTER_ALL;
}

// Auto-expands workspace groups only when a single group is present.
export function shouldAutoExpandArchiveGroup(groupCount: number): boolean {
  return groupCount === 1;
}

// Computes whether an archive workspace group is expanded, honoring temporary overrides while filtered.
export function isArchiveGroupExpanded(
  expanded: boolean,
  isFiltered: boolean,
  filterOverride: boolean | null = null,
): boolean {
  if (isFiltered) {
    return filterOverride ?? true;
  }
  return expanded;
}

export interface ArchiveGroupExpansionState {
  prevUnfilteredGroupCount: number;
  prevIsFiltered: boolean;
  unfilteredOpenByGroup: Readonly<Record<string, boolean>>;
  filteredOpenByGroup: Readonly<Record<string, boolean>>;
}

// Creates the initial archive group expansion state for the current unfiltered groups and filter mode.
export function createArchiveGroupExpansionState(
  unfilteredGroupCount: number,
  isFiltered: boolean,
): ArchiveGroupExpansionState {
  return {
    prevUnfilteredGroupCount: unfilteredGroupCount,
    prevIsFiltered: isFiltered,
    unfilteredOpenByGroup: {},
    filteredOpenByGroup: {},
  };
}

// Reconciles group expansion maps across filter transitions, group pruning, and dynamic shrink-to-one.
export function reconcileArchiveGroupExpansionState(
  state: ArchiveGroupExpansionState,
  unfilteredGroupKeys: ReadonlySet<string>,
  isFiltered: boolean,
): ArchiveGroupExpansionState {
  const unfilteredGroupCount = unfilteredGroupKeys.size;
  const shrunkToSingleGroup =
    state.prevUnfilteredGroupCount > 1 && unfilteredGroupCount === 1;
  let nextUnfiltered = state.unfilteredOpenByGroup;
  if (shrunkToSingleGroup) {
    nextUnfiltered = {};
  } else {
    for (const key of Object.keys(nextUnfiltered)) {
      if (!unfilteredGroupKeys.has(key)) {
        const pruned: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(nextUnfiltered)) {
          if (unfilteredGroupKeys.has(k)) {
            pruned[k] = v;
          }
        }
        nextUnfiltered = pruned;
        break;
      }
    }
  }
  const nextFiltered =
    state.prevIsFiltered !== isFiltered ? {} : state.filteredOpenByGroup;
  if (
    state.prevUnfilteredGroupCount === unfilteredGroupCount &&
    state.prevIsFiltered === isFiltered &&
    nextUnfiltered === state.unfilteredOpenByGroup &&
    nextFiltered === state.filteredOpenByGroup
  ) {
    return state;
  }
  return {
    prevUnfilteredGroupCount: unfilteredGroupCount,
    prevIsFiltered: isFiltered,
    unfilteredOpenByGroup: nextUnfiltered,
    filteredOpenByGroup: nextFiltered,
  };
}

// Records a manual collapse or expand toggle in the active (filtered or unfiltered) expansion map.
export function toggleArchiveGroupExpansion(
  state: ArchiveGroupExpansionState,
  groupKey: string,
  nextOpen: boolean,
  isFiltered: boolean,
): ArchiveGroupExpansionState {
  if (isFiltered) {
    return {
      ...state,
      filteredOpenByGroup: {
        ...state.filteredOpenByGroup,
        [groupKey]: nextOpen,
      },
    };
  }
  return {
    ...state,
    unfilteredOpenByGroup: {
      ...state.unfilteredOpenByGroup,
      [groupKey]: nextOpen,
    },
  };
}

// Resolves whether one workspace group is expanded under the reconciled expansion state.
export function resolveArchiveGroupExpanded(
  state: ArchiveGroupExpansionState,
  groupKey: string,
  unfilteredGroupCount: number,
  isFiltered: boolean,
): boolean {
  if (isFiltered) {
    return isArchiveGroupExpanded(
      false,
      true,
      state.filteredOpenByGroup[groupKey] ?? null,
    );
  }
  const defaultOpen = shouldAutoExpandArchiveGroup(unfilteredGroupCount);
  return state.unfilteredOpenByGroup[groupKey] ?? defaultOpen;
}

// Determines whether an Escape keydown should clear the archive search box instead of closing Settings.
export function shouldClearSearchOnEscape(
  event: EscapeKeyLike,
  query: string,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false;
  }
  if (isImeComposing(event)) return false;
  return query.length > 0;
}
