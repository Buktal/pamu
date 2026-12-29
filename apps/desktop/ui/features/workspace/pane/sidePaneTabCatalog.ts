/**
 * Pure presentation metadata catalog resolving ordered right side-pane tab descriptors
 * for both the dynamic tab strip and the searchable tab overview popover.
 */
import type { TFunction } from "i18next";
import { extractPathBasename } from "@/lib/executionRoot";
import {
  type BrowserSidePaneTab,
  buildSubagentDirectoryTabId,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  type SideChatSidePaneTab,
  type SubagentSidePaneTab,
} from "@/state";

export type SidePaneTabVisualKind =
  | "files"
  | "changes"
  | "file"
  | "diff"
  | "browser"
  | "subagent-dir"
  | "subagent"
  | "side-chat";

export interface SidePaneTabDescriptor {
  tabId: string;
  kind: SidePaneTabVisualKind;
  title: string;
  tooltip: string;
  iconFileName?: string;
  badge?: string;
  openedAt?: number;
  tabTestId: string;
  closeTestId: string;
  closeAriaLabel: string;
  subagentTab?: SubagentSidePaneTab;
}

export interface SidePaneTabCatalogInput {
  sidePaneTabOrder: readonly string[];
  fileTabs: readonly FileSidePaneTab[];
  diffTabs: readonly DiffSidePaneTab[];
  browserTabs: readonly BrowserSidePaneTab[];
  subagentTabs: readonly SubagentSidePaneTab[];
  sideChatTabs: readonly SideChatSidePaneTab[];
  subagentDirectoryThreadId: string | null;
  builtinTabOpenedAt?: Partial<
    Record<"files" | "changes" | "subagent-dir", number>
  >;
}

// Resolves built-in singleton tabs (`files`, `changes`, `subagent-dir`).
function resolveBuiltinTabDescriptor(
  tabId: string,
  input: SidePaneTabCatalogInput,
  t: TFunction,
): SidePaneTabDescriptor | null {
  if (tabId === "files") {
    const title = t("sidePane.tabFiles");
    return {
      tabId,
      kind: "files",
      title,
      tooltip: title,
      openedAt: input.builtinTabOpenedAt?.files,
      tabTestId: "side-pane-tab-files",
      closeTestId: "side-pane-close-files",
      closeAriaLabel: t("sidePane.closeTabAria", { title }),
    };
  }
  if (tabId === "changes") {
    const title = t("sidePane.tabChanges");
    return {
      tabId,
      kind: "changes",
      title,
      tooltip: title,
      openedAt: input.builtinTabOpenedAt?.changes,
      tabTestId: "side-pane-tab-changes",
      closeTestId: "side-pane-close-changes",
      closeAriaLabel: t("sidePane.closeTabAria", { title }),
    };
  }
  if (
    input.subagentDirectoryThreadId &&
    tabId === buildSubagentDirectoryTabId(input.subagentDirectoryThreadId)
  ) {
    const title = t("subagents.directoryTitle");
    return {
      tabId,
      kind: "subagent-dir",
      title,
      tooltip: title,
      openedAt: input.builtinTabOpenedAt?.["subagent-dir"],
      tabTestId: "side-pane-tab-subagent-directory",
      closeTestId: "side-pane-close-subagent-directory",
      closeAriaLabel: t("subagents.closeTabAria", { title }),
    };
  }
  return null;
}

// Resolves dynamic file, diff, browser, subagent, or side-chat tabs by ID.
function resolveDynamicTabDescriptor(
  tabId: string,
  input: SidePaneTabCatalogInput,
  t: TFunction,
): SidePaneTabDescriptor | null {
  const fileTab = input.fileTabs.find((tab) => tab.tabId === tabId);
  if (fileTab) {
    return {
      tabId,
      kind: "file",
      title: fileTab.title,
      tooltip: fileTab.relativePath,
      iconFileName: fileTab.title,
      openedAt: fileTab.openedAt,
      tabTestId: `side-pane-tab-file-${fileTab.relativePath}`,
      closeTestId: `side-pane-close-file-${fileTab.relativePath}`,
      closeAriaLabel: t("sidePane.closeTabAria", { title: fileTab.title }),
    };
  }
  const diffTab = input.diffTabs.find((tab) => tab.tabId === tabId);
  if (diffTab) {
    const fileName = extractPathBasename(diffTab.file.path);
    return {
      tabId,
      kind: "diff",
      title: fileName,
      tooltip: diffTab.file.path,
      iconFileName: fileName,
      badge: "D",
      openedAt: diffTab.openedAt,
      tabTestId: `side-pane-tab-diff-${diffTab.file.path}`,
      closeTestId: `side-pane-close-diff-${diffTab.file.path}`,
      closeAriaLabel: t("sidePane.closeTabAria", { title: fileName }),
    };
  }
  const browserTab = input.browserTabs.find((tab) => tab.tabId === tabId);
  if (browserTab) {
    const title = browserTab.title || t("browserPreview.defaultTabTitle");
    return {
      tabId,
      kind: "browser",
      title,
      tooltip: browserTab.url,
      openedAt: browserTab.openedAt,
      tabTestId: `side-pane-tab-browser-${browserTab.tabId}`,
      closeTestId: `side-pane-close-browser-${browserTab.tabId}`,
      closeAriaLabel: t("browserPreview.closeTabAria", { title }),
    };
  }
  const subagentTab = input.subagentTabs.find((tab) => tab.tabId === tabId);
  if (subagentTab) {
    return {
      tabId,
      kind: "subagent",
      title: subagentTab.title,
      tooltip: subagentTab.title,
      openedAt: subagentTab.openedAt,
      tabTestId: `side-pane-tab-subagent-${subagentTab.subagentId}`,
      closeTestId: `side-pane-close-subagent-${subagentTab.subagentId}`,
      closeAriaLabel: t("subagents.closeTabAria", { title: subagentTab.title }),
      subagentTab,
    };
  }
  const sideChatTab = input.sideChatTabs.find((tab) => tab.tabId === tabId);
  if (sideChatTab) {
    return {
      tabId,
      kind: "side-chat",
      title: sideChatTab.title,
      tooltip: sideChatTab.title,
      openedAt: sideChatTab.openedAt,
      tabTestId: `side-pane-tab-side-chat-${sideChatTab.tabId}`,
      closeTestId: `side-pane-close-side-chat-${sideChatTab.tabId}`,
      closeAriaLabel: t("sideChat.closeTabAria", { title: sideChatTab.title }),
    };
  }
  return null;
}

// Resolves all currently open side-pane tab descriptors in display order.
export function resolveOrderedSidePaneTabs(
  input: SidePaneTabCatalogInput,
  t: TFunction,
): SidePaneTabDescriptor[] {
  const descriptors: SidePaneTabDescriptor[] = [];
  for (const tabId of input.sidePaneTabOrder) {
    const resolved =
      resolveBuiltinTabDescriptor(tabId, input, t) ??
      resolveDynamicTabDescriptor(tabId, input, t);
    if (resolved) descriptors.push(resolved);
  }
  return descriptors;
}
