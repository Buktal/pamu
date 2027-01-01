/**
 * Shared LRU eviction, close-patch, thread-pruning, and activation helpers for dynamic right-pane tabs.
 */
import { extractPathBasename } from "@/lib/executionRoot";
import type { LayoutStoreState } from "@/state/layoutStore";
import {
  buildDiffSidePaneTabId,
  buildFileSidePaneTabId,
  buildSubagentDirectoryTabId,
  ensureTabInOrder,
  MAX_OPEN_DIFF_TABS,
  MAX_OPEN_FILE_TABS,
  NEW_TAB_SIDE_PANE_ID,
  type OpenDiffTabInput,
  type OpenFileTabInput,
  pushRecentClosedTab,
  type RecentClosedSidePaneTab,
  removeTabsFromOrder,
  resolveActiveAfterClose,
  snapshotSidePaneTab,
} from "./recent";

export { buildSubagentDirectoryTabId };

import type { SideChatSidePaneTab } from "./tabs";

export type LayoutSet = (
  partial:
    | Partial<LayoutStoreState>
    | ((
        state: LayoutStoreState,
      ) => Partial<LayoutStoreState> | LayoutStoreState),
) => void;

let dynamicTabAccessSeq = 0;

// Returns a strictly monotonic LRU access sequence number shared across dynamic tabs.
export function nextDynamicTabAccessSeq(): number {
  dynamicTabAccessSeq += 1;
  return dynamicTabAccessSeq;
}

// Builds the deterministic side-pane tab identifier for one read-only subagent detail tab.
export function buildSubagentTabId(
  threadId: string,
  subagentId: string,
): string {
  return `subagent:${threadId}:${subagentId}`;
}

// Builds the deterministic side-pane tab identifier for one read-only side-chat tab.
export function buildSideChatTabId(
  parentThreadId: string,
  slotKey: string,
): string {
  return `side-chat:${parentThreadId}:${slotKey}`;
}

// Builds the deterministic side-pane tab identifier for one built-in browser preview tab.
export function buildBrowserTabId(slotKey: string): string {
  return `browser:${slotKey}`;
}

// Evicts the least-recently-accessed evictable tab until `tabs.length < maxTabs`, returning `null` if none can be evicted.
function evictLruTab<T extends { tabId: string; lastAccessedAt: number }>(
  tabs: T[],
  activeTabId: string,
  maxTabs: number,
  canEvict?: (tab: T) => boolean,
): T[] | null {
  const evicted: T[] = [];
  while (tabs.length >= maxTabs) {
    let nonActiveVictim = -1;
    let oldestNonActive = Number.POSITIVE_INFINITY;
    let activeVictim = -1;
    let oldestActive = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < tabs.length; idx += 1) {
      const candidate = tabs[idx];
      if (!candidate || (canEvict && !canEvict(candidate))) continue;
      if (candidate.tabId !== activeTabId) {
        if (candidate.lastAccessedAt < oldestNonActive) {
          oldestNonActive = candidate.lastAccessedAt;
          nonActiveVictim = idx;
        }
      } else if (candidate.lastAccessedAt < oldestActive) {
        oldestActive = candidate.lastAccessedAt;
        activeVictim = idx;
      }
    }
    const victimIndex = nonActiveVictim !== -1 ? nonActiveVictim : activeVictim;
    if (victimIndex === -1) return null;
    const removed = tabs.splice(victimIndex, 1);
    evicted.push(...removed);
  }
  return evicted;
}

// Appends a tab into a bounded LRU slice while preferring non-active evictable victims.
export function pushBoundedLruTab<
  T extends { tabId: string; lastAccessedAt: number },
>(
  tabs: readonly T[],
  activeSidePaneTabId: string,
  maxTabs: number,
  entry: T,
  onEvicted?: (evicted: T[]) => void,
  canEvict?: (tab: T) => boolean,
): { accepted: boolean; nextTabs: T[]; evictedIds: string[] } {
  const nextTabs = [...tabs];
  const evicted = evictLruTab(nextTabs, activeSidePaneTabId, maxTabs, canEvict);
  if (evicted === null) {
    return { accepted: false, nextTabs: [...tabs], evictedIds: [] };
  }
  if (evicted.length > 0) onEvicted?.(evicted);
  nextTabs.push(entry);
  return {
    accepted: true,
    nextTabs,
    evictedIds: evicted.map((tab) => tab.tabId),
  };
}

// Removes one tab from a dynamic collection, updates tab order, records recent close, and picks neighbor.
export function closeOrderedDynamicTab<T extends { tabId: string }>(
  state: LayoutStoreState,
  tabs: readonly T[],
  key:
    | "fileTabs"
    | "diffTabs"
    | "subagentTabs"
    | "sideChatTabs"
    | "browserTabs",
  tabId: string,
  recordClosed = true,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (!tabs.some((tab) => tab.tabId === tabId)) return state;
  const removed = new Set([tabId]);
  const snapshot = recordClosed ? snapshotSidePaneTab(state, tabId) : null;
  const nextOrder = removeTabsFromOrder(state.sidePaneTabOrder, removed);
  return {
    [key]: tabs.filter((tab) => tab.tabId !== tabId),
    sidePaneTabOrder: nextOrder,
    activeSidePaneTabId: resolveActiveAfterClose(
      state.sidePaneTabOrder,
      nextOrder,
      state.activeSidePaneTabId,
      removed,
    ),
    ...(snapshot
      ? {
          recentClosedTabs: pushRecentClosedTab(
            state.recentClosedTabs,
            snapshot,
          ),
        }
      : {}),
  };
}

// Closes the subagent directory tab and restores a neighbor tab or the new-tab launcher.
export function closeSubagentDirectoryTabPatch(
  state: LayoutStoreState,
): Partial<LayoutStoreState> | LayoutStoreState {
  const dirTabId = state.subagentDirectoryThreadId
    ? buildSubagentDirectoryTabId(state.subagentDirectoryThreadId)
    : null;
  if (!dirTabId) return state;
  const removed = new Set([dirTabId]);
  const snapshot = snapshotSidePaneTab(state, dirTabId);
  const nextOrder = removeTabsFromOrder(state.sidePaneTabOrder, removed);
  const nextBuiltinOpenedAt = { ...state.builtinTabOpenedAt };
  delete nextBuiltinOpenedAt["subagent-dir"];
  return {
    subagentDirectoryThreadId: null,
    builtinTabOpenedAt: nextBuiltinOpenedAt,
    sidePaneTabOrder: nextOrder,
    activeSidePaneTabId: resolveActiveAfterClose(
      state.sidePaneTabOrder,
      nextOrder,
      state.activeSidePaneTabId,
      removed,
    ),
    ...(snapshot
      ? {
          recentClosedTabs: pushRecentClosedTab(
            state.recentClosedTabs,
            snapshot,
          ),
        }
      : {}),
  };
}

// Checks whether a recently closed snapshot survives thread deletion or active-thread pruning.
function shouldKeepRecentClosedForThread(
  entry: RecentClosedSidePaneTab,
  keepThread: (threadId: string) => boolean,
  checkChildThread: boolean,
): boolean {
  const payload = entry.payload;
  if (!payload) return true;
  if (payload.kind === "diff") return keepThread(payload.input.threadId);
  if (payload.kind === "subagent" || payload.kind === "subagent-dir") {
    return keepThread(payload.threadId);
  }
  if (payload.kind === "side-chat") {
    if (!keepThread(payload.parentThreadId)) return false;
    return (
      !checkChildThread ||
      !payload.childThreadId ||
      keepThread(payload.childThreadId)
    );
  }
  return true;
}

// Filters thread-bound open tabs and recently closed snapshots with a shared predicate.
function filterThreadBoundTabs(
  state: LayoutStoreState,
  keepThread: (threadId: string) => boolean,
  checkChildThread: boolean,
): {
  patch: Partial<LayoutStoreState> | null;
  removedSideChatTabs: SideChatSidePaneTab[];
} {
  const removedIds = new Set<string>();
  const keepDirectory =
    state.subagentDirectoryThreadId !== null &&
    keepThread(state.subagentDirectoryThreadId);
  const nextDirectoryThreadId = keepDirectory
    ? state.subagentDirectoryThreadId
    : null;
  const nextBuiltinOpenedAt = { ...state.builtinTabOpenedAt };
  if (!keepDirectory && state.subagentDirectoryThreadId) {
    removedIds.add(
      buildSubagentDirectoryTabId(state.subagentDirectoryThreadId),
    );
    delete nextBuiltinOpenedAt["subagent-dir"];
  }
  const nextSubagentTabs = state.subagentTabs.filter((tab) => {
    const keep = keepThread(tab.threadId);
    if (!keep) removedIds.add(tab.tabId);
    return keep;
  });
  const nextDiffTabs = state.diffTabs.filter((tab) => {
    const keep = keepThread(tab.threadId);
    if (!keep) removedIds.add(tab.tabId);
    return keep;
  });
  const removedSideChatTabs: SideChatSidePaneTab[] = [];
  const nextSideChatTabs = state.sideChatTabs.filter((tab) => {
    const keep =
      keepThread(tab.parentThreadId) &&
      (!checkChildThread ||
        !tab.childThreadId ||
        keepThread(tab.childThreadId));
    if (!keep) {
      removedIds.add(tab.tabId);
      removedSideChatTabs.push(tab);
    }
    return keep;
  });
  const nextRecentClosedTabs = state.recentClosedTabs.filter((entry) =>
    shouldKeepRecentClosedForThread(entry, keepThread, checkChildThread),
  );
  if (
    removedIds.size === 0 &&
    nextRecentClosedTabs.length === state.recentClosedTabs.length
  ) {
    return { patch: null, removedSideChatTabs: [] };
  }
  const nextOrder = removeTabsFromOrder(state.sidePaneTabOrder, removedIds);
  return {
    patch: {
      subagentTabs: nextSubagentTabs,
      diffTabs: nextDiffTabs,
      sideChatTabs: nextSideChatTabs,
      recentClosedTabs: nextRecentClosedTabs,
      subagentDirectoryThreadId: nextDirectoryThreadId,
      builtinTabOpenedAt: nextBuiltinOpenedAt,
      sidePaneTabOrder: nextOrder,
      activeSidePaneTabId: resolveActiveAfterClose(
        state.sidePaneTabOrder,
        nextOrder,
        state.activeSidePaneTabId,
        removedIds,
      ),
    },
    removedSideChatTabs,
  };
}

// Closes all subagent, directory, diff, side-chat, and matching recent tabs bound to `threadId`.
export function closeTabsForThreadPatch(
  state: LayoutStoreState,
  threadId: string,
): {
  patch: Partial<LayoutStoreState> | null;
  removedSideChatTabs: SideChatSidePaneTab[];
} {
  return filterThreadBoundTabs(state, (id) => id !== threadId, true);
}

// Filters out dynamic and recently closed thread-bound tabs belonging to inactive threads.
export function pruneDynamicTabsPatch(
  state: LayoutStoreState,
  activeThreadId: string | null,
): Partial<LayoutStoreState> | LayoutStoreState {
  const { patch } = filterThreadBoundTabs(
    state,
    (id) => activeThreadId !== null && id === activeThreadId,
    false,
  );
  return patch ?? state;
}

// Closes one tab ID regardless of category (`files`, `changes`, file, diff, browser, subagent, side-chat).
export function closeSingleTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (tabId === NEW_TAB_SIDE_PANE_ID) return state;
  if (tabId === "files" || tabId === "changes") {
    if (!state.sidePaneTabOrder.includes(tabId)) return state;
    const removed = new Set([tabId]);
    const snapshot = snapshotSidePaneTab(state, tabId);
    const nextOrder = removeTabsFromOrder(state.sidePaneTabOrder, removed);
    const nextBuiltinOpenedAt = { ...state.builtinTabOpenedAt };
    delete nextBuiltinOpenedAt[tabId];
    return {
      sidePaneTabOrder: nextOrder,
      builtinTabOpenedAt: nextBuiltinOpenedAt,
      activeSidePaneTabId: resolveActiveAfterClose(
        state.sidePaneTabOrder,
        nextOrder,
        state.activeSidePaneTabId,
        removed,
      ),
      ...(snapshot
        ? {
            recentClosedTabs: pushRecentClosedTab(
              state.recentClosedTabs,
              snapshot,
            ),
          }
        : {}),
    };
  }
  if (state.fileTabs.some((tab) => tab.tabId === tabId)) {
    return closeOrderedDynamicTab(state, state.fileTabs, "fileTabs", tabId);
  }
  if (state.diffTabs.some((tab) => tab.tabId === tabId)) {
    return closeOrderedDynamicTab(state, state.diffTabs, "diffTabs", tabId);
  }
  if (state.browserTabs.some((tab) => tab.tabId === tabId)) {
    return closeOrderedDynamicTab(
      state,
      state.browserTabs,
      "browserTabs",
      tabId,
    );
  }
  if (state.subagentTabs.some((tab) => tab.tabId === tabId)) {
    return closeOrderedDynamicTab(
      state,
      state.subagentTabs,
      "subagentTabs",
      tabId,
    );
  }
  if (state.sideChatTabs.some((tab) => tab.tabId === tabId)) {
    return closeOrderedDynamicTab(
      state,
      state.sideChatTabs,
      "sideChatTabs",
      tabId,
    );
  }
  if (
    state.subagentDirectoryThreadId &&
    tabId === buildSubagentDirectoryTabId(state.subagentDirectoryThreadId)
  ) {
    return closeSubagentDirectoryTabPatch(state);
  }
  return state;
}

// Applies an open/focus update for one file preview tab with bounded LRU eviction.
function openFileTabPatch(
  state: LayoutStoreState,
  input: OpenFileTabInput,
  tabId: string,
  title: string,
  now: number,
  accessSeq: number,
): Partial<LayoutStoreState> | null {
  const existing = state.fileTabs.find((tab) => tab.tabId === tabId);
  if (existing) {
    return {
      sidePaneOpen: true,
      fullViewSurface: "side-pane",
      activeSidePaneTabId: tabId,
      sidePaneTabOrder: ensureTabInOrder(state.sidePaneTabOrder, tabId),
      fileTabs: state.fileTabs.map((tab) =>
        tab.tabId === tabId
          ? { ...tab, title, lastAccessedAt: accessSeq }
          : tab,
      ),
    };
  }
  const result = pushBoundedLruTab(
    state.fileTabs,
    state.activeSidePaneTabId,
    MAX_OPEN_FILE_TABS,
    {
      tabId,
      rootKey: input.rootKey,
      workspaceId: input.workspaceId,
      worktreePath: input.worktreePath,
      relativePath: input.relativePath,
      title,
      openedAt: now,
      lastAccessedAt: accessSeq,
    },
    undefined,
    (tab) => !state.protectedFileTabIds[tab.tabId],
  );
  if (!result.accepted) return null;
  const orderAfterEvict = removeTabsFromOrder(
    state.sidePaneTabOrder,
    new Set(result.evictedIds),
  );
  return {
    sidePaneOpen: true,
    fullViewSurface: "side-pane",
    activeSidePaneTabId: tabId,
    fileTabs: result.nextTabs,
    sidePaneTabOrder: ensureTabInOrder(orderAfterEvict, tabId),
  };
}

// Retargets open file tabs, order, active tab, and dirty-protection IDs after a file or directory rename.
function retargetFileTabsPatch(
  state: LayoutStoreState,
  rootKey: string,
  fromPath: string,
  toPath: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (fromPath === toPath) return state;
  const idMap = new Map<string, string>();
  let changed = false;
  const nextFileTabs = state.fileTabs.map((tab) => {
    if (tab.rootKey !== rootKey) return tab;
    const isExact = tab.relativePath === fromPath;
    const isChild = tab.relativePath.startsWith(`${fromPath}/`);
    if (!isExact && !isChild) return tab;
    const nextRelativePath = isExact
      ? toPath
      : `${toPath}${tab.relativePath.slice(fromPath.length)}`;
    const nextTabId = buildFileSidePaneTabId(rootKey, nextRelativePath);
    idMap.set(tab.tabId, nextTabId);
    changed = true;
    return {
      ...tab,
      tabId: nextTabId,
      relativePath: nextRelativePath,
      title: extractPathBasename(nextRelativePath),
    };
  });
  if (!changed) return state;
  const nextProtected: Record<string, true> = {};
  for (const id of Object.keys(state.protectedFileTabIds)) {
    nextProtected[idMap.get(id) ?? id] = true;
  }
  return {
    fileTabs: nextFileTabs,
    sidePaneTabOrder: state.sidePaneTabOrder.map((id) => idMap.get(id) ?? id),
    activeSidePaneTabId:
      idMap.get(state.activeSidePaneTabId) ?? state.activeSidePaneTabId,
    protectedFileTabIds: nextProtected,
  };
}

// Closes open and recently closed file tabs matching a trashed file or directory subtree.
function closeFileTabsForPathPatch(
  state: LayoutStoreState,
  rootKey: string,
  targetPath: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  const matches = (path: string) =>
    path === targetPath || path.startsWith(`${targetPath}/`);
  const removedIds = new Set<string>();
  const nextFileTabs = state.fileTabs.filter((tab) => {
    if (tab.rootKey === rootKey && matches(tab.relativePath)) {
      removedIds.add(tab.tabId);
      return false;
    }
    return true;
  });
  const nextRecent = state.recentClosedTabs.filter(
    (entry) =>
      !(
        entry.payload?.kind === "file" &&
        entry.payload.input.rootKey === rootKey &&
        matches(entry.payload.input.relativePath)
      ),
  );
  if (
    removedIds.size === 0 &&
    nextRecent.length === state.recentClosedTabs.length
  ) {
    return state;
  }
  const nextOrder = removeTabsFromOrder(state.sidePaneTabOrder, removedIds);
  const nextProtected: Record<string, true> = {};
  for (const id of Object.keys(state.protectedFileTabIds)) {
    if (!removedIds.has(id)) nextProtected[id] = true;
  }
  return {
    fileTabs: nextFileTabs,
    sidePaneTabOrder: nextOrder,
    activeSidePaneTabId: resolveActiveAfterClose(
      state.sidePaneTabOrder,
      nextOrder,
      state.activeSidePaneTabId,
      removedIds,
    ),
    recentClosedTabs: nextRecent,
    protectedFileTabIds: nextProtected,
  };
}

// Builds top-level file and checkpoint diff tab actions for `useLayoutStore`.
export function createFileAndDiffTabActions(set: LayoutSet) {
  return {
    openFileTab: (input: OpenFileTabInput): string | null => {
      const tabId = buildFileSidePaneTabId(input.rootKey, input.relativePath);
      const accessSeq = nextDynamicTabAccessSeq();
      const now = Date.now();
      const title =
        input.title?.trim() || extractPathBasename(input.relativePath);
      let openedTabId: string | null = tabId;
      set((state) => {
        const patch = openFileTabPatch(
          state,
          input,
          tabId,
          title,
          now,
          accessSeq,
        );
        if (!patch) {
          openedTabId = null;
          return state;
        }
        return patch;
      });
      return openedTabId;
    },
    closeFileTab: (tabId: string, opts?: { recordClosed?: boolean }) =>
      set((s) =>
        closeOrderedDynamicTab(
          s,
          s.fileTabs,
          "fileTabs",
          tabId,
          opts?.recordClosed ?? true,
        ),
      ),
    retargetFileTabs: (rootKey: string, fromPath: string, toPath: string) =>
      set((state) => retargetFileTabsPatch(state, rootKey, fromPath, toPath)),
    closeFileTabsForPath: (rootKey: string, targetPath: string) =>
      set((state) => closeFileTabsForPathPatch(state, rootKey, targetPath)),
    openDiffTab: (input: OpenDiffTabInput) => {
      const tabId = buildDiffSidePaneTabId(
        input.threadId,
        input.turnId,
        input.file.path,
      );
      const accessSeq = nextDynamicTabAccessSeq();
      const now = Date.now();
      set((state) => {
        const existing = state.diffTabs.find((tab) => tab.tabId === tabId);
        if (existing) {
          return {
            sidePaneOpen: true,
            fullViewSurface: "side-pane",
            activeSidePaneTabId: tabId,
            sidePaneTabOrder: ensureTabInOrder(state.sidePaneTabOrder, tabId),
            diffTabs: state.diffTabs.map((tab) =>
              tab.tabId === tabId
                ? { ...tab, file: input.file, lastAccessedAt: accessSeq }
                : tab,
            ),
          };
        }
        const { nextTabs, evictedIds } = pushBoundedLruTab(
          state.diffTabs,
          state.activeSidePaneTabId,
          MAX_OPEN_DIFF_TABS,
          {
            tabId,
            threadId: input.threadId,
            turnId: input.turnId,
            file: input.file,
            openedAt: now,
            lastAccessedAt: accessSeq,
          },
        );
        const orderAfterEvict = removeTabsFromOrder(
          state.sidePaneTabOrder,
          new Set(evictedIds),
        );
        return {
          sidePaneOpen: true,
          fullViewSurface: "side-pane",
          activeSidePaneTabId: tabId,
          diffTabs: nextTabs,
          sidePaneTabOrder: ensureTabInOrder(orderAfterEvict, tabId),
        };
      });
      return tabId;
    },
    closeDiffTab: (tabId: string) =>
      set((state) =>
        closeOrderedDynamicTab(state, state.diffTabs, "diffTabs", tabId),
      ),
  };
}
