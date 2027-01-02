/**
 * Pure multi-selection state machine, visible-order collector, stale-ID reconciler,
 * and batch capability summary for workspace sidebar threads.
 */

import type { Thread } from "@pamu/contracts";
import { isThreadArchiveBlocked } from "@/features/shell/thread-menu";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  sliceVisibleWorkspaceThreads,
  type WorkspaceThreadGroup,
} from "@/features/workspace/workspaceUtils";
import { resolveThreadLiveStatus } from "@/state";
import type { ThreadActivitySnapshot } from "./sidebarAttentionFilter";

export interface SidebarThreadSelectionState {
  selectedIds: readonly string[];
  anchorId: string | null;
}

export interface SidebarThreadClickModifiers {
  shiftKey: boolean;
  modKey: boolean;
}

export interface SidebarThreadClickResult {
  selection: SidebarThreadSelectionState;
  navigate: boolean;
}

export interface BatchSelectionSummary {
  count: number;
  selectedThreads: readonly Thread[];
  archivableThreads: readonly Thread[];
  allPinned: boolean;
  nextPinned: boolean;
  unreadThreadIds: readonly string[];
}

export const EMPTY_SIDEBAR_SELECTION: SidebarThreadSelectionState = {
  selectedIds: [],
  anchorId: null,
};

// Computes the inclusive contiguous slice between `startId` and `endId` within `orderedVisibleIds`.
function sliceRangeIds(
  orderedVisibleIds: readonly string[],
  startId: string | null,
  endId: string,
): string[] {
  const endIndex = orderedVisibleIds.indexOf(endId);
  if (endIndex < 0) return [endId];
  const startIndex = startId !== null ? orderedVisibleIds.indexOf(startId) : -1;
  if (startIndex < 0) return [endId];
  const low = Math.min(startIndex, endIndex);
  const high = Math.max(startIndex, endIndex);
  return orderedVisibleIds.slice(low, high + 1);
}

// Appends unique entries from `additions` onto `base` preserving first-seen order.
function mergeUniqueIds(
  base: readonly string[],
  additions: readonly string[],
): string[] {
  const seen = new Set(base);
  const next = [...base];
  for (const id of additions) {
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next;
}

// Applies a plain, Mod+Click toggle, or Shift+Click range click to the sidebar selection state.
export function applySidebarThreadClick(
  state: SidebarThreadSelectionState,
  params: {
    threadId: string;
    orderedVisibleIds: readonly string[];
    activeThreadId: string | null;
    modifiers: SidebarThreadClickModifiers;
  },
): SidebarThreadClickResult {
  const { threadId, orderedVisibleIds, activeThreadId, modifiers } = params;

  if (modifiers.shiftKey) {
    const candidateAnchor = state.anchorId ?? activeThreadId;
    const anchorIndex =
      candidateAnchor !== null
        ? orderedVisibleIds.indexOf(candidateAnchor)
        : -1;
    const resolvedAnchor = anchorIndex >= 0 ? candidateAnchor : threadId;
    const rangeIds = sliceRangeIds(orderedVisibleIds, resolvedAnchor, threadId);
    const nextSelected = modifiers.modKey
      ? mergeUniqueIds(state.selectedIds, rangeIds)
      : rangeIds;
    return {
      selection: { selectedIds: nextSelected, anchorId: resolvedAnchor },
      navigate: false,
    };
  }

  if (modifiers.modKey) {
    if (state.selectedIds.includes(threadId)) {
      const remaining = state.selectedIds.filter((id) => id !== threadId);
      const nextAnchor =
        remaining.length === 0
          ? null
          : state.anchorId === threadId
            ? (remaining[remaining.length - 1] ?? null)
            : state.anchorId;
      return {
        selection:
          remaining.length === 0
            ? EMPTY_SIDEBAR_SELECTION
            : { selectedIds: remaining, anchorId: nextAnchor },
        navigate: false,
      };
    }
    return {
      selection: {
        selectedIds: [...state.selectedIds, threadId],
        anchorId: threadId,
      },
      navigate: false,
    };
  }

  return {
    selection: clearSidebarSelection(state),
    navigate: true,
  };
}

// Resets sidebar multi-selection while keeping EMPTY_SIDEBAR_SELECTION referentially stable.
export function clearSidebarSelection(
  state: SidebarThreadSelectionState,
): SidebarThreadSelectionState {
  if (state.selectedIds.length === 0 && state.anchorId === null) {
    return state;
  }
  return EMPTY_SIDEBAR_SELECTION;
}

// Prunes deleted, archived, collapsed, or filtered-out thread IDs so selection never holds stale IDs.
export function reconcileSidebarSelection(
  state: SidebarThreadSelectionState,
  validThreadIds: ReadonlySet<string>,
): SidebarThreadSelectionState {
  if (state.selectedIds.length === 0 && state.anchorId === null) {
    return state;
  }
  const filteredIds = state.selectedIds.filter((id) => validThreadIds.has(id));
  const nextAnchor =
    filteredIds.length === 0
      ? null
      : state.anchorId !== null && validThreadIds.has(state.anchorId)
        ? state.anchorId
        : (filteredIds[filteredIds.length - 1] ?? null);
  if (
    filteredIds.length === state.selectedIds.length &&
    nextAnchor === state.anchorId
  ) {
    return state;
  }
  return filteredIds.length === 0
    ? EMPTY_SIDEBAR_SELECTION
    : { selectedIds: filteredIds, anchorId: nextAnchor };
}

// Removes a completed subset of IDs from selection while keeping any uncompleted items selected.
export function removeSidebarSelectionIds(
  state: SidebarThreadSelectionState,
  removedIds: ReadonlySet<string>,
): SidebarThreadSelectionState {
  if (removedIds.size === 0 || state.selectedIds.length === 0) {
    return state;
  }
  const kept = new Set(state.selectedIds.filter((id) => !removedIds.has(id)));
  return reconcileSidebarSelection(state, kept);
}

// Collects the exact top-to-bottom visible thread IDs rendered by the sidebar in its current mode.
export function collectVisibleSidebarThreadIds(params: {
  groups: readonly WorkspaceThreadGroup[];
  collapsedIds: Readonly<Record<string, boolean>>;
  visibleUnpinnedLimits: Readonly<Record<string, number>>;
  attentionOnly: boolean;
}): string[] {
  const { groups, collapsedIds, visibleUnpinnedLimits, attentionOnly } = params;
  const visibleIds: string[] = [];
  for (const group of groups) {
    if (!attentionOnly && collapsedIds[group.workspace.id]) continue;
    const limit =
      visibleUnpinnedLimits[group.workspace.id] ??
      DEFAULT_VISIBLE_UNPINNED_THREADS;
    const { visible } = sliceVisibleWorkspaceThreads(
      group.threads,
      limit,
      attentionOnly,
    );
    for (const thread of visible) {
      visibleIds.push(thread.id);
    }
  }
  return visibleIds;
}

// Derives resolved threads and per-action capabilities for the floating bottom batch bar.
export function deriveBatchSelectionSummary(
  selectedIds: readonly string[],
  threadsById: ReadonlyMap<string, Thread>,
  activity: ThreadActivitySnapshot,
): BatchSelectionSummary {
  const selectedThreads: Thread[] = [];
  for (const id of selectedIds) {
    const thread = threadsById.get(id);
    if (thread) selectedThreads.push(thread);
  }
  const archivableThreads = selectedThreads.filter(
    (thread) =>
      !isThreadArchiveBlocked(resolveThreadLiveStatus(activity, thread.id)),
  );
  const allPinned =
    selectedThreads.length > 0 &&
    selectedThreads.every((thread) => thread.pinnedAt !== null);
  const unreadThreadIds = selectedThreads
    .filter((thread) => Boolean(activity.unreadOutcomeByThreadId[thread.id]))
    .map((thread) => thread.id);
  return {
    count: selectedThreads.length,
    selectedThreads,
    archivableThreads,
    allPinned,
    nextPinned: !allPinned,
    unreadThreadIds,
  };
}
