/**
 * Dynamic closable right-pane tab types and store action assembler (`Files`, `Changes`, `File`,
 * `Diff`, `Browser`, `Subagent` directory/detail, `Side chat`, bulk close, and recent reopen).
 */
import {
  MAX_OPEN_BROWSER_TABS,
  MAX_OPEN_SIDE_CHAT_TABS,
  MAX_OPEN_SUBAGENT_TABS,
} from "@pamu/contracts";
import type { LayoutStoreState } from "@/state/layoutStore";
import { useSelectionQuoteStore } from "@/state/selectionQuoteStore";
import { appToast } from "@/state/toast";
import {
  buildBrowserTabId,
  buildSideChatTabId,
  buildSubagentDirectoryTabId,
  buildSubagentTabId,
  closeOrderedDynamicTab,
  closeSingleTabPatch,
  closeSubagentDirectoryTabPatch,
  closeTabsForThreadPatch,
  createFileAndDiffTabActions,
  type LayoutSet,
  nextDynamicTabAccessSeq,
  pruneDynamicTabsPatch,
  pushBoundedLruTab,
} from "./actions";
import {
  type BrowserSourceFileRef,
  type DiffSidePaneTab,
  ensureTabInOrder,
  type FileSidePaneTab,
  NEW_TAB_SIDE_PANE_ID,
  type OpenDiffTabInput,
  type OpenFileTabInput,
  pushRecentClosedTab,
  type RecentClosedSidePaneTab,
  removeTabsFromOrder,
  resolveActiveAfterClose,
  snapshotSidePaneTab,
} from "./recent";

export interface BrowserSidePaneTab {
  tabId: string;
  url: string;
  title: string;
  isLoading: boolean;
  sourceFile?: BrowserSourceFileRef | null;
  navigationSeq: number;
  openedAt: number;
  lastAccessedAt: number;
}

export interface OpenBrowserTabInput {
  url?: string;
  title?: string;
  sourceFile?: BrowserSourceFileRef | null;
  reuseExistingUrl?: boolean;
}

export interface SubagentSidePaneTab {
  tabId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  subagentId: string;
  nativeSubagentId: string;
  title: string;
  role?: string | null;
  openedAt: number;
  lastAccessedAt: number;
}

export interface OpenSubagentTabInput {
  threadId: string;
  turnId: string;
  itemId: string;
  subagentId: string;
  nativeSubagentId: string;
  title: string;
  role?: string | null;
}

export interface SideChatSidePaneTab {
  tabId: string;
  parentThreadId: string;
  childThreadId: string | null;
  title: string;
  openedAt: number;
  lastAccessedAt: number;
}

export interface OpenSideChatTabInput {
  parentThreadId: string;
  childThreadId?: string | null;
  title: string;
  draftKey?: string;
}

export {
  type BrowserSourceFileRef,
  buildSubagentDirectoryTabId,
  buildSubagentTabId,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  MAX_OPEN_BROWSER_TABS,
  MAX_OPEN_SIDE_CHAT_TABS,
  MAX_OPEN_SUBAGENT_TABS,
  NEW_TAB_SIDE_PANE_ID,
  type OpenDiffTabInput,
  type OpenFileTabInput,
  type RecentClosedSidePaneTab,
};

// Activates either a built-in side-pane tab, the new-tab launcher, or an open dynamic tab.
function activateSidePaneTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (tabId === NEW_TAB_SIDE_PANE_ID) {
    return {
      activeSidePaneTabId: NEW_TAB_SIDE_PANE_ID,
      fullViewSurface: "side-pane",
    };
  }
  if (tabId === "files" || tabId === "changes") {
    const alreadyOpen = state.sidePaneTabOrder.includes(tabId);
    return {
      activeSidePaneTabId: tabId,
      fullViewSurface: "side-pane",
      sidePaneTabOrder: ensureTabInOrder(state.sidePaneTabOrder, tabId),
      ...(!alreadyOpen
        ? {
            builtinTabOpenedAt: {
              ...state.builtinTabOpenedAt,
              [tabId]: Date.now(),
            },
          }
        : {}),
    };
  }
  if (
    state.subagentDirectoryThreadId &&
    tabId === buildSubagentDirectoryTabId(state.subagentDirectoryThreadId)
  ) {
    return { activeSidePaneTabId: tabId, fullViewSurface: "side-pane" };
  }
  const touch = <T extends { tabId: string; lastAccessedAt: number }>(
    tabs: readonly T[],
  ) => {
    const seq = nextDynamicTabAccessSeq();
    return tabs.map((tab) =>
      tab.tabId === tabId ? { ...tab, lastAccessedAt: seq } : tab,
    );
  };
  if (state.fileTabs.some((tab) => tab.tabId === tabId)) {
    return {
      activeSidePaneTabId: tabId,
      fullViewSurface: "side-pane",
      fileTabs: touch(state.fileTabs),
    };
  }
  if (state.diffTabs.some((tab) => tab.tabId === tabId)) {
    return {
      activeSidePaneTabId: tabId,
      fullViewSurface: "side-pane",
      diffTabs: touch(state.diffTabs),
    };
  }
  if (state.subagentTabs.some((tab) => tab.tabId === tabId)) {
    return {
      activeSidePaneTabId: tabId,
      fullViewSurface: "side-pane",
      subagentTabs: touch(state.subagentTabs),
    };
  }
  if (state.sideChatTabs.some((tab) => tab.tabId === tabId)) {
    return {
      activeSidePaneTabId: tabId,
      fullViewSurface: "side-pane",
      sideChatTabs: touch(state.sideChatTabs),
    };
  }
  if (state.browserTabs.some((tab) => tab.tabId === tabId)) {
    return {
      activeSidePaneTabId: tabId,
      fullViewSurface: "side-pane",
      browserTabs: touch(state.browserTabs),
    };
  }
  return state;
}

// Normalizes equivalent browser URLs (e.g. `http://localhost:5173` vs `:5173/`) for tab reuse.
function normalizeBrowserReuseKey(url: string): string {
  try {
    return new URL(url).toString();
  } catch {
    return url.trim();
  }
}

// Returns whether a browser tab holds only an unnavigated blank document without a source file.
function isBlankBrowserTab(tab: BrowserSidePaneTab): boolean {
  if (tab.sourceFile) return false;
  const trimmed = tab.url.trim().toLowerCase();
  return trimmed.length === 0 || trimmed === "about:blank";
}

// Emits a lightweight toast after LRU browser-tab eviction without coupling state actions to `@/i18n`.
function notifyBrowserTabEviction(
  evictedTabs: readonly BrowserSidePaneTab[],
): void {
  if (evictedTabs.length === 0) return;
  const nonBlank = evictedTabs.find((tab) => !isBlankBrowserTab(tab));
  if (nonBlank) {
    appToast.infoKey("browserPreview.tabEvictedNotice", {
      params: {
        title: nonBlank.title.trim() || nonBlank.url,
        max: MAX_OPEN_BROWSER_TABS,
      },
    });
    return;
  }
  appToast.infoKey("browserPreview.tabLimitEvictedNotice", {
    params: { max: MAX_OPEN_BROWSER_TABS },
  });
}

// Builds built-in browser preview tab mutation actions for `useLayoutStore`.
function createBrowserTabActions(set: LayoutSet) {
  return {
    openBrowserTab: (input: OpenBrowserTabInput = {}) => {
      const url = input.url?.trim() || "about:blank";
      const reuseKey = normalizeBrowserReuseKey(url);
      const accessSeq = nextDynamicTabAccessSeq();
      const now = Date.now();
      const reuse = input.reuseExistingUrl !== false && url !== "about:blank";
      let resolvedTabId = buildBrowserTabId(`tab-${accessSeq}`);
      let evictedTabs: BrowserSidePaneTab[] = [];
      set((state) => {
        const existing = reuse
          ? state.browserTabs.find(
              (tab) => normalizeBrowserReuseKey(tab.url) === reuseKey,
            )
          : undefined;
        if (existing) {
          resolvedTabId = existing.tabId;
          return {
            sidePaneOpen: true,
            fullViewSurface: "side-pane",
            activeSidePaneTabId: existing.tabId,
            sidePaneTabOrder: ensureTabInOrder(
              state.sidePaneTabOrder,
              existing.tabId,
            ),
            browserTabs: state.browserTabs.map((tab) =>
              tab.tabId === existing.tabId
                ? {
                    ...tab,
                    ...(input.title ? { title: input.title } : {}),
                    ...(input.sourceFile !== undefined
                      ? { sourceFile: input.sourceFile }
                      : {}),
                    lastAccessedAt: accessSeq,
                  }
                : tab,
            ),
          };
        }
        const { nextTabs, evictedIds } = pushBoundedLruTab(
          state.browserTabs,
          state.activeSidePaneTabId,
          MAX_OPEN_BROWSER_TABS,
          {
            tabId: resolvedTabId,
            url,
            title: input.title?.trim() || (url === "about:blank" ? "" : url),
            isLoading: false,
            sourceFile: input.sourceFile ?? null,
            navigationSeq: accessSeq,
            openedAt: now,
            lastAccessedAt: accessSeq,
          },
          (evicted) => {
            evictedTabs = evicted;
          },
        );
        let recentClosedTabs = state.recentClosedTabs;
        for (const evicted of evictedTabs) {
          if (isBlankBrowserTab(evicted)) continue;
          const snapshot = snapshotSidePaneTab(state, evicted.tabId);
          if (snapshot) {
            recentClosedTabs = pushRecentClosedTab(recentClosedTabs, snapshot);
          }
        }
        const orderAfterEvict = removeTabsFromOrder(
          state.sidePaneTabOrder,
          new Set(evictedIds),
        );
        return {
          sidePaneOpen: true,
          fullViewSurface: "side-pane",
          activeSidePaneTabId: resolvedTabId,
          browserTabs: nextTabs,
          recentClosedTabs,
          sidePaneTabOrder: ensureTabInOrder(orderAfterEvict, resolvedTabId),
        };
      });
      notifyBrowserTabEviction(evictedTabs);
      return resolvedTabId;
    },
    updateBrowserTabState: (
      tabId: string,
      patch: Partial<
        Pick<
          BrowserSidePaneTab,
          "url" | "title" | "isLoading" | "navigationSeq" | "sourceFile"
        >
      >,
    ) =>
      set((state) => {
        if (!state.browserTabs.some((tab) => tab.tabId === tabId)) return state;
        return {
          browserTabs: state.browserTabs.map((tab) =>
            tab.tabId === tabId ? { ...tab, ...patch } : tab,
          ),
        };
      }),
    closeBrowserTab: (tabId: string) =>
      set((state) =>
        closeOrderedDynamicTab(state, state.browserTabs, "browserTabs", tabId),
      ),
  };
}

// Closes multiple tab IDs in one atomic state update while recording recent entries and clearing quotes.
function closeBatchTabs(
  set: LayoutSet,
  filterKeep: (tabId: string) => boolean,
): void {
  let removedQuoteScopes: string[] = [];
  set((state) => {
    const closingIds = state.sidePaneTabOrder.filter((id) => !filterKeep(id));
    if (closingIds.length === 0) return state;
    const removed = new Set(closingIds);
    let recent = state.recentClosedTabs;
    for (const id of closingIds) {
      const snap = snapshotSidePaneTab(state, id);
      if (snap) recent = pushRecentClosedTab(recent, snap);
    }
    removedQuoteScopes = state.sideChatTabs
      .filter((tab) => removed.has(tab.tabId))
      .map((tab) => tab.childThreadId ?? tab.tabId);
    const nextOrder = removeTabsFromOrder(state.sidePaneTabOrder, removed);
    const nextDirId =
      state.subagentDirectoryThreadId &&
      removed.has(buildSubagentDirectoryTabId(state.subagentDirectoryThreadId))
        ? null
        : state.subagentDirectoryThreadId;
    const nextBuiltinOpenedAt = { ...state.builtinTabOpenedAt };
    if (removed.has("files")) delete nextBuiltinOpenedAt.files;
    if (removed.has("changes")) delete nextBuiltinOpenedAt.changes;
    if (nextDirId === null && state.subagentDirectoryThreadId !== null) {
      delete nextBuiltinOpenedAt["subagent-dir"];
    }
    return {
      sidePaneTabOrder: nextOrder,
      builtinTabOpenedAt: nextBuiltinOpenedAt,
      fileTabs: state.fileTabs.filter((tab) => !removed.has(tab.tabId)),
      diffTabs: state.diffTabs.filter((tab) => !removed.has(tab.tabId)),
      browserTabs: state.browserTabs.filter((tab) => !removed.has(tab.tabId)),
      subagentTabs: state.subagentTabs.filter((tab) => !removed.has(tab.tabId)),
      sideChatTabs: state.sideChatTabs.filter((tab) => !removed.has(tab.tabId)),
      subagentDirectoryThreadId: nextDirId,
      recentClosedTabs: recent,
      activeSidePaneTabId: resolveActiveAfterClose(
        state.sidePaneTabOrder,
        nextOrder,
        state.activeSidePaneTabId,
        removed,
      ),
    };
  });
  if (removedQuoteScopes.length > 0) {
    const quoteStore = useSelectionQuoteStore.getState();
    for (const scopeId of removedQuoteScopes) quoteStore.clearQuotes(scopeId);
  }
}

// Builds subagent detail and directory open/close actions.
function createSubagentTabActions(set: LayoutSet) {
  const openSubagentTab = (input: OpenSubagentTabInput) => {
    const tabId = buildSubagentTabId(input.threadId, input.subagentId);
    const accessSeq = nextDynamicTabAccessSeq();
    const now = Date.now();
    set((state) => {
      const existingIndex = state.subagentTabs.findIndex(
        (tab) => tab.tabId === tabId,
      );
      if (existingIndex >= 0) {
        return {
          sidePaneOpen: true,
          fullViewSurface: "side-pane",
          activeSidePaneTabId: tabId,
          sidePaneTabOrder: ensureTabInOrder(state.sidePaneTabOrder, tabId),
          subagentTabs: state.subagentTabs.map((tab, index) =>
            index === existingIndex
              ? {
                  ...tab,
                  turnId: input.turnId,
                  itemId: input.itemId,
                  title: input.title,
                  ...(input.role !== undefined ? { role: input.role } : {}),
                  lastAccessedAt: accessSeq,
                }
              : tab,
          ),
        };
      }
      const { nextTabs, evictedIds } = pushBoundedLruTab(
        state.subagentTabs,
        state.activeSidePaneTabId,
        MAX_OPEN_SUBAGENT_TABS,
        {
          tabId,
          threadId: input.threadId,
          turnId: input.turnId,
          itemId: input.itemId,
          subagentId: input.subagentId,
          nativeSubagentId: input.nativeSubagentId,
          title: input.title,
          ...(input.role !== undefined ? { role: input.role } : {}),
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
        subagentTabs: nextTabs,
        sidePaneTabOrder: ensureTabInOrder(orderAfterEvict, tabId),
      };
    });
    return tabId;
  };
  const openSubagentDirectoryTab = (threadId: string) => {
    const tabId = buildSubagentDirectoryTabId(threadId);
    set((state) => ({
      sidePaneOpen: true,
      fullViewSurface: "side-pane",
      subagentDirectoryThreadId: threadId,
      activeSidePaneTabId: tabId,
      sidePaneTabOrder: ensureTabInOrder(state.sidePaneTabOrder, tabId),
      builtinTabOpenedAt: {
        ...state.builtinTabOpenedAt,
        "subagent-dir": state.builtinTabOpenedAt["subagent-dir"] ?? Date.now(),
      },
    }));
    return tabId;
  };
  return {
    openSubagentTab,
    closeSubagentTab: (tabId: string) =>
      set((state) =>
        closeOrderedDynamicTab(
          state,
          state.subagentTabs,
          "subagentTabs",
          tabId,
        ),
      ),
    openSubagentDirectoryTab,
    closeSubagentDirectoryTab: () =>
      set((state) => closeSubagentDirectoryTabPatch(state)),
  };
}

// Builds side-chat open/bind/rename/close actions with quote-store cleanup.
function createSideChatTabActions(set: LayoutSet) {
  const openSideChatTab = (input: OpenSideChatTabInput) => {
    const accessSeq = nextDynamicTabAccessSeq();
    const now = Date.now();
    const slotKey =
      input.childThreadId ?? input.draftKey ?? `draft-${accessSeq}`;
    const tabId = buildSideChatTabId(input.parentThreadId, slotKey);
    let evictedTabs: SideChatSidePaneTab[] = [];
    set((state) => {
      const existing = state.sideChatTabs.find(
        (tab) =>
          tab.tabId === tabId ||
          (input.childThreadId &&
            tab.parentThreadId === input.parentThreadId &&
            tab.childThreadId === input.childThreadId),
      );
      if (existing) {
        return {
          sidePaneOpen: true,
          fullViewSurface: "side-pane",
          activeSidePaneTabId: existing.tabId,
          sidePaneTabOrder: ensureTabInOrder(
            state.sidePaneTabOrder,
            existing.tabId,
          ),
          sideChatTabs: state.sideChatTabs.map((tab) =>
            tab.tabId === existing.tabId
              ? { ...tab, title: input.title, lastAccessedAt: accessSeq }
              : tab,
          ),
        };
      }
      const { nextTabs, evictedIds } = pushBoundedLruTab(
        state.sideChatTabs,
        state.activeSidePaneTabId,
        MAX_OPEN_SIDE_CHAT_TABS,
        {
          tabId,
          parentThreadId: input.parentThreadId,
          childThreadId: input.childThreadId ?? null,
          title: input.title,
          openedAt: now,
          lastAccessedAt: accessSeq,
        },
        (evicted) => {
          evictedTabs = evicted;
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
        sideChatTabs: nextTabs,
        sidePaneTabOrder: ensureTabInOrder(orderAfterEvict, tabId),
      };
    });
    if (evictedTabs.length > 0) {
      const quoteStore = useSelectionQuoteStore.getState();
      for (const tab of evictedTabs) {
        quoteStore.clearQuotes(tab.childThreadId ?? tab.tabId);
      }
    }
    return tabId;
  };
  return {
    openSideChatTab,
    bindSideChatTabThread: (
      tabId: string,
      childThreadId: string,
      title?: string,
    ) =>
      set((state) => ({
        sideChatTabs: state.sideChatTabs.map((tab) =>
          tab.tabId === tabId
            ? { ...tab, childThreadId, ...(title ? { title } : {}) }
            : tab,
        ),
      })),
    updateSideChatTabTitle: (tabId: string, title: string) =>
      set((state) => ({
        sideChatTabs: state.sideChatTabs.map((tab) =>
          tab.tabId === tabId ? { ...tab, title } : tab,
        ),
      })),
    closeSideChatTab: (tabId: string) => {
      let removedQuoteScopeId: string | null = null;
      set((state) => {
        const target = state.sideChatTabs.find((tab) => tab.tabId === tabId);
        if (target) removedQuoteScopeId = target.childThreadId ?? target.tabId;
        return closeOrderedDynamicTab(
          state,
          state.sideChatTabs,
          "sideChatTabs",
          tabId,
        );
      });
      if (removedQuoteScopeId) {
        useSelectionQuoteStore.getState().clearQuotes(removedQuoteScopeId);
      }
    },
  };
}

// Combines subagent detail, subagent directory, and side-chat actions.
function createSubagentAndSideChatActions(set: LayoutSet) {
  return {
    ...createSubagentTabActions(set),
    ...createSideChatTabActions(set),
  };
}

// Dispatches a recently-closed tab snapshot back to its corresponding tab opener.
function dispatchReopenClosedPayload(
  set: LayoutSet,
  payload: NonNullable<RecentClosedSidePaneTab["payload"]>,
  openers: {
    fileAndDiff: ReturnType<typeof createFileAndDiffTabActions>;
    browser: ReturnType<typeof createBrowserTabActions>;
    subagents: ReturnType<typeof createSubagentAndSideChatActions>;
  },
): boolean {
  if (payload.kind === "files" || payload.kind === "changes") {
    const kind = payload.kind;
    set((state) => ({
      sidePaneOpen: true,
      fullViewSurface: "side-pane",
      activeSidePaneTabId: kind,
      sidePaneTabOrder: ensureTabInOrder(state.sidePaneTabOrder, kind),
      builtinTabOpenedAt: {
        ...state.builtinTabOpenedAt,
        [kind]: Date.now(),
      },
    }));
  } else if (payload.kind === "file") {
    return openers.fileAndDiff.openFileTab(payload.input) !== null;
  } else if (payload.kind === "diff") {
    openers.fileAndDiff.openDiffTab(payload.input);
  } else if (payload.kind === "browser") {
    openers.browser.openBrowserTab({
      url: payload.url,
      title: payload.title,
      sourceFile: payload.sourceFile ?? null,
      reuseExistingUrl: true,
    });
  } else if (payload.kind === "subagent") {
    openers.subagents.openSubagentTab(payload);
  } else if (payload.kind === "side-chat") {
    openers.subagents.openSideChatTab({
      parentThreadId: payload.parentThreadId,
      childThreadId: payload.childThreadId,
      title: payload.title,
    });
  } else if (payload.kind === "subagent-dir") {
    openers.subagents.openSubagentDirectoryTab(payload.threadId);
  }
  return true;
}

// Builds uniform tab close, bulk close, thread-pruning, and recent-reopen actions.
function createTabCloseAndReopenActions(
  set: LayoutSet,
  openers: {
    fileAndDiff: ReturnType<typeof createFileAndDiffTabActions>;
    browser: ReturnType<typeof createBrowserTabActions>;
    subagents: ReturnType<typeof createSubagentAndSideChatActions>;
  },
) {
  const reopenClosedSidePaneTab = (
    closedId: string,
  ): "reopened" | "limit_reached" | "missing" => {
    let target: RecentClosedSidePaneTab | undefined;
    set((state) => {
      target = state.recentClosedTabs.find(
        (item) => item.closedId === closedId,
      );
      return state;
    });
    if (!target) return "missing";
    if (
      target.payload &&
      !dispatchReopenClosedPayload(set, target.payload, openers)
    ) {
      return "limit_reached";
    }
    set((state) => ({
      recentClosedTabs: state.recentClosedTabs.filter(
        (item) => item.closedId !== closedId,
      ),
    }));
    return "reopened";
  };

  return {
    closeSidePaneTab: (tabId: string) => {
      let removedQuoteScopeId: string | null = null;
      set((state) => {
        const target = state.sideChatTabs.find((tab) => tab.tabId === tabId);
        if (target) removedQuoteScopeId = target.childThreadId ?? target.tabId;
        return closeSingleTabPatch(state, tabId);
      });
      if (removedQuoteScopeId) {
        useSelectionQuoteStore.getState().clearQuotes(removedQuoteScopeId);
      }
    },
    closeOtherSidePaneTabs: (tabId: string) =>
      closeBatchTabs(set, (id) => id === tabId),
    closeAllSidePaneTabs: () => closeBatchTabs(set, () => false),
    reopenClosedSidePaneTab,
    reopenLastClosedSidePaneTab: ():
      | "reopened"
      | "limit_reached"
      | "missing" => {
      let latestClosedId: string | null = null;
      set((state) => {
        latestClosedId = state.recentClosedTabs[0]?.closedId ?? null;
        return state;
      });
      if (!latestClosedId) return "missing";
      return reopenClosedSidePaneTab(latestClosedId);
    },
    closeTabsForThread: (threadId: string) => {
      let removed: SideChatSidePaneTab[] = [];
      set((state) => {
        const result = closeTabsForThreadPatch(state, threadId);
        removed = result.removedSideChatTabs;
        return result.patch ?? state;
      });
      return removed;
    },
    pruneDynamicTabsForThread: (activeThreadId: string | null) => {
      let prunedQuoteScopes: string[] = [];
      set((state) => {
        prunedQuoteScopes = state.sideChatTabs
          .filter(
            (tab) =>
              activeThreadId === null || tab.parentThreadId !== activeThreadId,
          )
          .map((tab) => tab.childThreadId ?? tab.tabId);
        return pruneDynamicTabsPatch(state, activeThreadId);
      });
      if (prunedQuoteScopes.length > 0) {
        const quoteStore = useSelectionQuoteStore.getState();
        for (const scopeId of prunedQuoteScopes) {
          quoteStore.clearQuotes(scopeId);
        }
      }
    },
  };
}

// Builds dynamic subagent, side-chat, browser, file, diff, bulk close, and reopen tab actions.
export function createDynamicSidePaneTabActions(set: LayoutSet) {
  const fileAndDiff = createFileAndDiffTabActions(set);
  const browser = createBrowserTabActions(set);
  const subagents = createSubagentAndSideChatActions(set);
  const closeAndReopen = createTabCloseAndReopenActions(set, {
    fileAndDiff,
    browser,
    subagents,
  });

  return {
    setActiveSidePaneTabId: (tabId: string) =>
      set((state) => activateSidePaneTabPatch(state, tabId)),
    openNewTabLauncher: () =>
      set({
        sidePaneOpen: true,
        fullViewSurface: "side-pane",
        activeSidePaneTabId: NEW_TAB_SIDE_PANE_ID,
      }),
    ...subagents,
    ...closeAndReopen,
    ...fileAndDiff,
    ...browser,
  };
}
