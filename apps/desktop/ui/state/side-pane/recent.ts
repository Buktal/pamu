/**
 * Constants, types, tab-order utilities, and bounded recently-closed tab snapshots
 * for the single-layer dynamic right side pane.
 */
import type { CheckpointFileSummary } from "@pamu/contracts";
import { extractPathBasename } from "@/lib/executionRoot";
import type { LayoutStoreState } from "@/state/layoutStore";

export const MAX_OPEN_FILE_TABS = 16;
export const MAX_OPEN_DIFF_TABS = 16;
export const MAX_RECENT_CLOSED_SIDE_PANE_TABS = 16;
export const NEW_TAB_SIDE_PANE_ID = "new-tab";

export type FullViewSurface = "side-pane" | "conversation";

export interface BrowserSourceFileRef {
  workspaceId: string;
  worktreePath: string | null;
  relativePath: string;
}

export interface FileSidePaneTab {
  /** Stable tab key (`file:<rootKey>:<relativePath>`). */
  tabId: string;
  rootKey: string;
  workspaceId: string;
  worktreePath: string | null;
  relativePath: string;
  title: string;
  openedAt: number;
  lastAccessedAt: number;
}

export interface OpenFileTabInput {
  rootKey: string;
  workspaceId: string;
  worktreePath: string | null;
  relativePath: string;
  title?: string;
}

export interface DiffSidePaneTab {
  /** Stable tab key (`diff:<threadId>:<turnId>:<path>`). */
  tabId: string;
  threadId: string;
  turnId: string;
  file: CheckpointFileSummary;
  openedAt: number;
  lastAccessedAt: number;
}

export interface OpenDiffTabInput {
  threadId: string;
  turnId: string;
  file: CheckpointFileSummary;
}

export type RecentClosedTabKind =
  | "files"
  | "changes"
  | "file"
  | "diff"
  | "browser"
  | "subagent"
  | "side-chat"
  | "subagent-dir";

export interface RecentClosedSidePaneTab {
  closedId: string;
  tabId: string;
  kind: RecentClosedTabKind;
  title: string;
  closedAt: number;
  payload?:
    | { kind: "files" }
    | { kind: "changes" }
    | { kind: "file"; input: OpenFileTabInput }
    | { kind: "diff"; input: OpenDiffTabInput }
    | {
        kind: "browser";
        url: string;
        title: string;
        sourceFile?: BrowserSourceFileRef | null;
      }
    | {
        kind: "subagent";
        threadId: string;
        turnId: string;
        itemId: string;
        subagentId: string;
        nativeSubagentId: string;
        title: string;
        role?: string | null;
      }
    | {
        kind: "side-chat";
        parentThreadId: string;
        childThreadId: string | null;
        title: string;
      }
    | { kind: "subagent-dir"; threadId: string };
}

let closedTabSeq = 0;

// Returns a strictly monotonic ID for recently-closed tab snapshots.
function nextClosedTabId(): string {
  closedTabSeq += 1;
  return `closed-${closedTabSeq}`;
}

// Builds the deterministic side-pane tab identifier for one thread's subagent directory tab.
export function buildSubagentDirectoryTabId(threadId: string): string {
  return `subagent-dir:${threadId}`;
}

// Builds the deterministic side-pane tab identifier for one workspace file preview tab.
export function buildFileSidePaneTabId(
  rootKey: string,
  relativePath: string,
): string {
  return `file:${rootKey}:${relativePath}`;
}

// Builds the deterministic side-pane tab identifier for one checkpoint diff tab.
export function buildDiffSidePaneTabId(
  threadId: string,
  turnId: string,
  path: string,
): string {
  return `diff:${threadId}:${turnId}:${path}`;
}

// Appends `tabId` to `order` only when not already present (preserving existing tab placement).
export function ensureTabInOrder(
  order: readonly string[],
  tabId: string,
): string[] {
  if (tabId === NEW_TAB_SIDE_PANE_ID) return [...order];
  return order.includes(tabId) ? [...order] : [...order, tabId];
}

// Removes one or more tab IDs from `order` while keeping remaining order intact.
export function removeTabsFromOrder(
  order: readonly string[],
  removedIds: ReadonlySet<string>,
): string[] {
  return order.filter((id) => !removedIds.has(id));
}

// Resolves the next active tab ID after closing `closingTabId` from `prevOrder`.
export function resolveActiveAfterClose(
  prevOrder: readonly string[],
  nextOrder: readonly string[],
  activeTabId: string,
  removedIds: ReadonlySet<string>,
): string {
  if (!removedIds.has(activeTabId)) return activeTabId;
  if (nextOrder.length === 0) return NEW_TAB_SIDE_PANE_ID;
  const closingIndex = prevOrder.indexOf(activeTabId);
  if (closingIndex >= 0) {
    for (let idx = closingIndex; idx < prevOrder.length; idx += 1) {
      const candidate = prevOrder[idx];
      if (candidate && !removedIds.has(candidate)) return candidate;
    }
    for (let idx = closingIndex - 1; idx >= 0; idx -= 1) {
      const candidate = prevOrder[idx];
      if (candidate && !removedIds.has(candidate)) return candidate;
    }
  }
  return nextOrder[nextOrder.length - 1] ?? NEW_TAB_SIDE_PANE_ID;
}

// Records one closed tab snapshot at the front of the bounded recently-closed list.
export function pushRecentClosedTab(
  recent: readonly RecentClosedSidePaneTab[],
  entry: Omit<RecentClosedSidePaneTab, "closedId" | "closedAt">,
): RecentClosedSidePaneTab[] {
  const deduped = recent.filter((item) => item.tabId !== entry.tabId);
  return [
    {
      ...entry,
      closedId: nextClosedTabId(),
      closedAt: Date.now(),
    },
    ...deduped,
  ].slice(0, MAX_RECENT_CLOSED_SIDE_PANE_TABS);
}

// Builds a restorable closed-tab snapshot from the current store state for any closable tab ID.
export function snapshotSidePaneTab(
  state: LayoutStoreState,
  tabId: string,
): Omit<RecentClosedSidePaneTab, "closedId" | "closedAt"> | null {
  if (tabId === "files") {
    return { tabId, kind: "files", title: "Files", payload: { kind: "files" } };
  }
  if (tabId === "changes") {
    return {
      tabId,
      kind: "changes",
      title: "Changes",
      payload: { kind: "changes" },
    };
  }
  const fileTab = state.fileTabs.find((tab) => tab.tabId === tabId);
  if (fileTab) {
    return {
      tabId,
      kind: "file",
      title: fileTab.title,
      payload: {
        kind: "file",
        input: {
          rootKey: fileTab.rootKey,
          workspaceId: fileTab.workspaceId,
          worktreePath: fileTab.worktreePath,
          relativePath: fileTab.relativePath,
          title: fileTab.title,
        },
      },
    };
  }
  const diffTab = state.diffTabs.find((tab) => tab.tabId === tabId);
  if (diffTab) {
    return {
      tabId,
      kind: "diff",
      title: extractPathBasename(diffTab.file.path),
      payload: {
        kind: "diff",
        input: {
          threadId: diffTab.threadId,
          turnId: diffTab.turnId,
          file: diffTab.file,
        },
      },
    };
  }
  const browserTab = state.browserTabs.find((tab) => tab.tabId === tabId);
  if (browserTab) {
    return {
      tabId,
      kind: "browser",
      title: browserTab.title || browserTab.url,
      payload: {
        kind: "browser",
        url: browserTab.url,
        title: browserTab.title,
        sourceFile: browserTab.sourceFile ?? null,
      },
    };
  }
  const subagentTab = state.subagentTabs.find((tab) => tab.tabId === tabId);
  if (subagentTab) {
    return {
      tabId,
      kind: "subagent",
      title: subagentTab.title,
      payload: {
        kind: "subagent",
        threadId: subagentTab.threadId,
        turnId: subagentTab.turnId,
        itemId: subagentTab.itemId,
        subagentId: subagentTab.subagentId,
        nativeSubagentId: subagentTab.nativeSubagentId,
        title: subagentTab.title,
        role: subagentTab.role,
      },
    };
  }
  const sideChatTab = state.sideChatTabs.find((tab) => tab.tabId === tabId);
  if (sideChatTab) {
    return {
      tabId,
      kind: "side-chat",
      title: sideChatTab.title,
      payload: {
        kind: "side-chat",
        parentThreadId: sideChatTab.parentThreadId,
        childThreadId: sideChatTab.childThreadId,
        title: sideChatTab.title,
      },
    };
  }
  if (
    state.subagentDirectoryThreadId &&
    tabId === buildSubagentDirectoryTabId(state.subagentDirectoryThreadId)
  ) {
    return {
      tabId,
      kind: "subagent-dir",
      title: "Subagents",
      payload: {
        kind: "subagent-dir",
        threadId: state.subagentDirectoryThreadId,
      },
    };
  }
  return null;
}
