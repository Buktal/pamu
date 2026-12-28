/**
 * Dynamic closable right-pane tab helpers (`Subagent` detail/directory tabs and `Side chat` tabs)
 * extracted from `layoutStore.ts` to keep the root layout store focused and bounded.
 */
import {
  MAX_OPEN_BROWSER_TABS,
  MAX_OPEN_SIDE_CHAT_TABS,
  MAX_OPEN_SUBAGENT_TABS,
} from "@pamu/contracts";
import type { LayoutStoreState } from "./layoutStore";
import { useSelectionQuoteStore } from "./selectionQuoteStore";

export interface BrowserSidePaneTab {
  /** Stable tab key (`browser:<slotKey>` matching host child WebView validation). */
  tabId: string;
  url: string;
  title: string;
  isLoading: boolean;
  /** Monotonic sequence bumped solely by explicit user/link navigation requests (not redirects). */
  navigationSeq: number;
  lastAccessedAt: number;
}

export interface OpenBrowserTabInput {
  url?: string;
  title?: string;
  reuseExistingUrl?: boolean;
}

export interface SubagentSidePaneTab {
  /** Stable tab key (`subagent:<threadId>:<subagentId>`). */
  tabId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  subagentId: string;
  nativeSubagentId: string;
  title: string;
  /** Optional subagent role matching timeline avatar identity hashing. */
  role?: string | null;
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
  /** Stable tab key (`side-chat:<parentThreadId>:<slotId>`). */
  tabId: string;
  parentThreadId: string;
  /** Persisted child side-chat thread ID once its first turn is created; `null` while drafting. */
  childThreadId: string | null;
  title: string;
  lastAccessedAt: number;
}

export interface OpenSideChatTabInput {
  parentThreadId: string;
  childThreadId?: string | null;
  title: string;
  /** Optional explicit tab suffix when creating a brand-new draft side chat. */
  draftKey?: string;
}

export {
  MAX_OPEN_BROWSER_TABS,
  MAX_OPEN_SIDE_CHAT_TABS,
  MAX_OPEN_SUBAGENT_TABS,
};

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

// Builds the deterministic side-pane tab identifier for one thread's subagent directory tab.
export function buildSubagentDirectoryTabId(threadId: string): string {
  return `subagent-dir:${threadId}`;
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

// Evicts the least-recently-accessed non-active tab until `tabs.length < maxTabs`.
function evictLruTab<T extends { tabId: string; lastAccessedAt: number }>(
  tabs: T[],
  activeTabId: string,
  maxTabs: number,
): T[] {
  const evicted: T[] = [];
  while (tabs.length >= maxTabs) {
    let victimIndex = -1;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < tabs.length; idx += 1) {
      const candidate = tabs[idx];
      if (!candidate) continue;
      if (
        candidate.tabId !== activeTabId &&
        candidate.lastAccessedAt < oldestAccess
      ) {
        oldestAccess = candidate.lastAccessedAt;
        victimIndex = idx;
      }
    }
    const removed = tabs.splice(victimIndex === -1 ? 0 : victimIndex, 1);
    evicted.push(...removed);
  }
  return evicted;
}

// Activates either a built-in side-pane tab or an existing dynamic subagent / side-chat tab.
export function activateSidePaneTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  if (tabId === "files" || tabId === "changes") {
    return { sidePaneTab: tabId, activeSidePaneTabId: tabId };
  }
  if (
    state.subagentDirectoryThreadId &&
    tabId === buildSubagentDirectoryTabId(state.subagentDirectoryThreadId)
  ) {
    return { activeSidePaneTabId: tabId };
  }
  if (state.subagentTabs.some((tab) => tab.tabId === tabId)) {
    const seq = nextDynamicTabAccessSeq();
    return {
      activeSidePaneTabId: tabId,
      subagentTabs: state.subagentTabs.map((tab) =>
        tab.tabId === tabId ? { ...tab, lastAccessedAt: seq } : tab,
      ),
    };
  }
  if (state.sideChatTabs.some((tab) => tab.tabId === tabId)) {
    const seq = nextDynamicTabAccessSeq();
    return {
      activeSidePaneTabId: tabId,
      sideChatTabs: state.sideChatTabs.map((tab) =>
        tab.tabId === tabId ? { ...tab, lastAccessedAt: seq } : tab,
      ),
    };
  }
  if (state.browserTabs.some((tab) => tab.tabId === tabId)) {
    const seq = nextDynamicTabAccessSeq();
    return {
      activeSidePaneTabId: tabId,
      browserTabs: state.browserTabs.map((tab) =>
        tab.tabId === tabId ? { ...tab, lastAccessedAt: seq } : tab,
      ),
    };
  }
  return state;
}

// Removes one tab from `tabs` and returns the neighbor fallback active tab ID when closing the active tab.
function closeDynamicTab<T extends { tabId: string }>(
  tabs: readonly T[],
  activeSidePaneTabId: string,
  fallbackTabId: string,
  tabId: string,
): { nextTabs: T[]; nextActiveTabId: string } | null {
  const closingIndex = tabs.findIndex((tab) => tab.tabId === tabId);
  if (closingIndex === -1) return null;
  const nextTabs = tabs.filter((tab) => tab.tabId !== tabId);
  if (activeSidePaneTabId !== tabId) {
    return { nextTabs, nextActiveTabId: activeSidePaneTabId };
  }
  const neighbor = nextTabs[closingIndex] ?? nextTabs[closingIndex - 1] ?? null;
  return {
    nextTabs,
    nextActiveTabId: neighbor ? neighbor.tabId : fallbackTabId,
  };
}

// Appends a tab into a bounded LRU slice while preferring non-active eviction victims.
function pushBoundedLruTab<T extends { tabId: string; lastAccessedAt: number }>(
  tabs: readonly T[],
  activeSidePaneTabId: string,
  maxTabs: number,
  entry: T,
  onEvicted?: (evicted: T[]) => void,
): T[] {
  const nextTabs = [...tabs];
  const evicted = evictLruTab(nextTabs, activeSidePaneTabId, maxTabs);
  if (evicted.length > 0) onEvicted?.(evicted);
  nextTabs.push(entry);
  return nextTabs;
}

// Upserts a subagent side-pane tab while enforcing the 8-tab LRU cap, preferring non-active victims.
export function upsertSubagentTabPatch(
  state: LayoutStoreState,
  input: OpenSubagentTabInput,
  tabId: string,
  accessSeq: number,
): Partial<LayoutStoreState> {
  const existingIndex = state.subagentTabs.findIndex(
    (tab) => tab.tabId === tabId,
  );
  if (existingIndex >= 0) {
    return {
      sidePaneOpen: true,
      activeSidePaneTabId: tabId,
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
  const nextTabs = pushBoundedLruTab(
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
      lastAccessedAt: accessSeq,
    },
  );
  return {
    sidePaneOpen: true,
    activeSidePaneTabId: tabId,
    subagentTabs: nextTabs,
  };
}

// Upserts a read-only side-chat tab anchored to `parentThreadId`, enforcing the 8-tab LRU cap.
export function upsertSideChatTabPatch(
  state: LayoutStoreState,
  input: OpenSideChatTabInput,
  tabId: string,
  accessSeq: number,
  onEvicted?: (evicted: SideChatSidePaneTab[]) => void,
): Partial<LayoutStoreState> {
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
      activeSidePaneTabId: existing.tabId,
      sideChatTabs: state.sideChatTabs.map((tab) =>
        tab.tabId === existing.tabId
          ? { ...tab, title: input.title, lastAccessedAt: accessSeq }
          : tab,
      ),
    };
  }
  const nextTabs = pushBoundedLruTab(
    state.sideChatTabs,
    state.activeSidePaneTabId,
    MAX_OPEN_SIDE_CHAT_TABS,
    {
      tabId,
      parentThreadId: input.parentThreadId,
      childThreadId: input.childThreadId ?? null,
      title: input.title,
      lastAccessedAt: accessSeq,
    },
    onEvicted,
  );
  return {
    sidePaneOpen: true,
    activeSidePaneTabId: tabId,
    sideChatTabs: nextTabs,
  };
}

// Removes one open subagent tab and resolves fallback active tab selection cleanly.
export function closeSubagentTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  const closed = closeDynamicTab(
    state.subagentTabs,
    state.activeSidePaneTabId,
    state.sidePaneTab,
    tabId,
  );
  if (!closed) return state;
  return {
    subagentTabs: closed.nextTabs,
    activeSidePaneTabId: closed.nextActiveTabId,
  };
}

// Removes one open side-chat tab and resolves fallback active tab selection cleanly.
export function closeSideChatTabPatch(
  state: LayoutStoreState,
  tabId: string,
): Partial<LayoutStoreState> | LayoutStoreState {
  const closed = closeDynamicTab(
    state.sideChatTabs,
    state.activeSidePaneTabId,
    state.sidePaneTab,
    tabId,
  );
  if (!closed) return state;
  return {
    sideChatTabs: closed.nextTabs,
    activeSidePaneTabId: closed.nextActiveTabId,
  };
}

// Closes all subagent, directory, and side-chat tabs owned by or bound to `threadId`.
export function closeTabsForThreadPatch(
  state: LayoutStoreState,
  threadId: string,
): {
  patch: Partial<LayoutStoreState> | null;
  removedSideChatTabs: SideChatSidePaneTab[];
} {
  const nextDirectoryThreadId =
    state.subagentDirectoryThreadId === threadId
      ? null
      : state.subagentDirectoryThreadId;
  const nextSubagentTabs = state.subagentTabs.filter(
    (tab) => tab.threadId !== threadId,
  );
  const removedSideChatTabs = state.sideChatTabs.filter(
    (tab) => tab.parentThreadId === threadId || tab.childThreadId === threadId,
  );
  const nextSideChatTabs =
    removedSideChatTabs.length > 0
      ? state.sideChatTabs.filter(
          (tab) =>
            tab.parentThreadId !== threadId && tab.childThreadId !== threadId,
        )
      : state.sideChatTabs;
  if (
    nextDirectoryThreadId === state.subagentDirectoryThreadId &&
    nextSubagentTabs.length === state.subagentTabs.length &&
    removedSideChatTabs.length === 0
  ) {
    return { patch: null, removedSideChatTabs: [] };
  }
  const activeStillPresent =
    state.activeSidePaneTabId === "files" ||
    state.activeSidePaneTabId === "changes" ||
    (nextDirectoryThreadId !== null &&
      state.activeSidePaneTabId ===
        buildSubagentDirectoryTabId(nextDirectoryThreadId)) ||
    nextSubagentTabs.some((tab) => tab.tabId === state.activeSidePaneTabId) ||
    nextSideChatTabs.some((tab) => tab.tabId === state.activeSidePaneTabId) ||
    state.browserTabs.some((tab) => tab.tabId === state.activeSidePaneTabId);
  return {
    patch: {
      subagentTabs: nextSubagentTabs,
      sideChatTabs: nextSideChatTabs,
      subagentDirectoryThreadId: nextDirectoryThreadId,
      activeSidePaneTabId: activeStillPresent
        ? state.activeSidePaneTabId
        : state.sidePaneTab,
    },
    removedSideChatTabs,
  };
}

// Filters out dynamic subagent and side-chat tabs belonging to inactive threads.
export function pruneDynamicTabsPatch(
  state: LayoutStoreState,
  activeThreadId: string | null,
): Partial<LayoutStoreState> | LayoutStoreState {
  const nextDirectoryThreadId =
    state.subagentDirectoryThreadId &&
    state.subagentDirectoryThreadId === activeThreadId
      ? state.subagentDirectoryThreadId
      : null;
  const directoryChanged =
    nextDirectoryThreadId !== state.subagentDirectoryThreadId;
  const nextSubagentTabs = activeThreadId
    ? state.subagentTabs.filter((tab) => tab.threadId === activeThreadId)
    : [];
  const nextSideChatTabs = activeThreadId
    ? state.sideChatTabs.filter((tab) => tab.parentThreadId === activeThreadId)
    : [];
  const subagentsChanged =
    nextSubagentTabs.length !== state.subagentTabs.length;
  const sideChatsChanged =
    nextSideChatTabs.length !== state.sideChatTabs.length;
  if (!directoryChanged && !subagentsChanged && !sideChatsChanged) {
    return state;
  }
  const activeStillPresent =
    state.activeSidePaneTabId === "files" ||
    state.activeSidePaneTabId === "changes" ||
    (nextDirectoryThreadId !== null &&
      state.activeSidePaneTabId ===
        buildSubagentDirectoryTabId(nextDirectoryThreadId)) ||
    nextSubagentTabs.some((tab) => tab.tabId === state.activeSidePaneTabId) ||
    nextSideChatTabs.some((tab) => tab.tabId === state.activeSidePaneTabId) ||
    state.browserTabs.some((tab) => tab.tabId === state.activeSidePaneTabId);
  return {
    subagentTabs: nextSubagentTabs,
    sideChatTabs: nextSideChatTabs,
    subagentDirectoryThreadId: nextDirectoryThreadId,
    activeSidePaneTabId: activeStillPresent
      ? state.activeSidePaneTabId
      : state.sidePaneTab,
  };
}

// Closes the subagent directory tab and restores a remaining subagent or built-in tab.
export function closeSubagentDirectoryTabPatch(
  state: LayoutStoreState,
): Partial<LayoutStoreState> | LayoutStoreState {
  const dirTabId = state.subagentDirectoryThreadId
    ? buildSubagentDirectoryTabId(state.subagentDirectoryThreadId)
    : null;
  if (!dirTabId) return state;
  if (state.activeSidePaneTabId !== dirTabId) {
    return { subagentDirectoryThreadId: null };
  }
  const lastSubagent = state.subagentTabs[state.subagentTabs.length - 1];
  return {
    subagentDirectoryThreadId: null,
    activeSidePaneTabId: lastSubagent ? lastSubagent.tabId : state.sidePaneTab,
  };
}

type LayoutSet = (
  partial:
    | Partial<LayoutStoreState>
    | ((
        state: LayoutStoreState,
      ) => Partial<LayoutStoreState> | LayoutStoreState),
) => void;

// Normalizes equivalent browser URLs (e.g. `http://localhost:5173` vs `:5173/`) for tab reuse.
function normalizeBrowserReuseKey(url: string): string {
  try {
    return new URL(url).toString();
  } catch {
    return url.trim();
  }
}

// Builds built-in browser preview tab mutation actions for `useLayoutStore`.
function createBrowserTabActions(set: LayoutSet) {
  return {
    openBrowserTab: (input: OpenBrowserTabInput = {}) => {
      const url = input.url?.trim() || "about:blank";
      const reuseKey = normalizeBrowserReuseKey(url);
      const accessSeq = nextDynamicTabAccessSeq();
      const reuse = input.reuseExistingUrl !== false && url !== "about:blank";
      let resolvedTabId = buildBrowserTabId(`tab-${accessSeq}`);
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
            activeSidePaneTabId: existing.tabId,
            browserTabs: state.browserTabs.map((tab) =>
              tab.tabId === existing.tabId
                ? {
                    ...tab,
                    ...(input.title ? { title: input.title } : {}),
                    lastAccessedAt: accessSeq,
                  }
                : tab,
            ),
          };
        }
        const nextTabs = pushBoundedLruTab(
          state.browserTabs,
          state.activeSidePaneTabId,
          MAX_OPEN_BROWSER_TABS,
          {
            tabId: resolvedTabId,
            url,
            title: input.title?.trim() || (url === "about:blank" ? "" : url),
            isLoading: false,
            navigationSeq: accessSeq,
            lastAccessedAt: accessSeq,
          },
        );
        return {
          sidePaneOpen: true,
          activeSidePaneTabId: resolvedTabId,
          browserTabs: nextTabs,
        };
      });
      return resolvedTabId;
    },
    updateBrowserTabState: (
      tabId: string,
      patch: Partial<
        Pick<
          BrowserSidePaneTab,
          "url" | "title" | "isLoading" | "navigationSeq"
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
      set((state) => {
        const closed = closeDynamicTab(
          state.browserTabs,
          state.activeSidePaneTabId,
          state.sidePaneTab,
          tabId,
        );
        if (!closed) return state;
        return {
          browserTabs: closed.nextTabs,
          activeSidePaneTabId: closed.nextActiveTabId,
        };
      }),
  };
}

// Builds dynamic subagent, side-chat, and browser tab mutation actions for `useLayoutStore`.
export function createDynamicSidePaneTabActions(set: LayoutSet) {
  return {
    setActiveSidePaneTabId: (tabId: string) =>
      set((state) => activateSidePaneTabPatch(state, tabId)),
    openSubagentTab: (input: OpenSubagentTabInput) => {
      const tabId = buildSubagentTabId(input.threadId, input.subagentId);
      const accessSeq = nextDynamicTabAccessSeq();
      set((state) => upsertSubagentTabPatch(state, input, tabId, accessSeq));
      return tabId;
    },
    closeSubagentTab: (tabId: string) =>
      set((state) => closeSubagentTabPatch(state, tabId)),
    openSideChatTab: (input: OpenSideChatTabInput) => {
      const accessSeq = nextDynamicTabAccessSeq();
      const slotKey =
        input.childThreadId ?? input.draftKey ?? `draft-${accessSeq}`;
      const tabId = buildSideChatTabId(input.parentThreadId, slotKey);
      let evictedTabs: SideChatSidePaneTab[] = [];
      set((state) =>
        upsertSideChatTabPatch(state, input, tabId, accessSeq, (evicted) => {
          evictedTabs = evicted;
        }),
      );
      if (evictedTabs.length > 0) {
        const quoteStore = useSelectionQuoteStore.getState();
        for (const tab of evictedTabs) {
          quoteStore.clearQuotes(tab.childThreadId ?? tab.tabId);
        }
      }
      return tabId;
    },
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
        if (target) {
          removedQuoteScopeId = target.childThreadId ?? target.tabId;
        }
        return closeSideChatTabPatch(state, tabId);
      });
      if (removedQuoteScopeId) {
        useSelectionQuoteStore.getState().clearQuotes(removedQuoteScopeId);
      }
    },
    openSubagentDirectoryTab: (threadId: string) => {
      const tabId = buildSubagentDirectoryTabId(threadId);
      set({
        sidePaneOpen: true,
        subagentDirectoryThreadId: threadId,
        activeSidePaneTabId: tabId,
      });
      return tabId;
    },
    closeSubagentDirectoryTab: () =>
      set((state) => closeSubagentDirectoryTabPatch(state)),
    closeTabsForThread: (threadId: string) => {
      let removed: SideChatSidePaneTab[] = [];
      set((state) => {
        const result = closeTabsForThreadPatch(state, threadId);
        removed = result.removedSideChatTabs;
        return result.patch ?? state;
      });
      return removed;
    },
    ...createBrowserTabActions(set),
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
