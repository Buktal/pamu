/**
 * Single-layer dynamic tab strip rendered inside `WorkspaceSidePane`.
 * Supports all tab categories (`files`, `changes`, `file`, `diff`, `browser`, `subagent`,
 * `subagent-dir`, `side-chat`) with right-click close menus, middle-click close, and auto-scroll.
 */

import {
  Bot,
  FolderTree,
  GitCompareArrows,
  Globe,
  MessageSquareMore,
} from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import {
  isTabDirty,
  useWorkspaceFilePreviewStore,
} from "@/features/workspace/file-preview/filePreviewStore";
import {
  type BrowserSidePaneTab,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  type SideChatSidePaneTab,
  type SubagentSidePaneTab,
  useThreadActivityStore,
} from "@/state";
import {
  resolveOrderedSidePaneTabs,
  type SidePaneTabDescriptor,
} from "./sidePaneTabCatalog";

export interface SidePaneDynamicTabStripProps {
  activeSidePaneTabId: string;
  sidePaneTabOrder: readonly string[];
  fileTabs: readonly FileSidePaneTab[];
  diffTabs: readonly DiffSidePaneTab[];
  browserTabs: readonly BrowserSidePaneTab[];
  subagentTabs: readonly SubagentSidePaneTab[];
  sideChatTabs: readonly SideChatSidePaneTab[];
  subagentDirectoryThreadId: string | null;
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseAllTabs: () => void;
}

// Renders the leading visual icon for one resolved side-pane tab descriptor.
function renderTabLeadingIcon(
  item: SidePaneTabDescriptor,
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode,
): ReactNode {
  if (item.kind === "files")
    return <FolderTree className="size-3.5 shrink-0" />;
  if (item.kind === "changes") {
    return <GitCompareArrows className="size-3.5 shrink-0" />;
  }
  if (item.kind === "file" || item.kind === "diff") {
    return (
      <WorkspaceFileIcon
        name={item.iconFileName ?? item.title}
        kind="file"
        className="size-3.5 shrink-0"
      />
    );
  }
  if (item.kind === "browser") {
    return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (item.kind === "subagent-dir") {
    return (
      <AgentAvatar color="slate" motionPaused className="size-4 shrink-0" />
    );
  }
  if (item.kind === "subagent") {
    return item.subagentTab && renderSubagentTabIcon ? (
      renderSubagentTabIcon(item.subagentTab)
    ) : (
      <Bot className="size-4 shrink-0 text-info-surface-foreground" />
    );
  }
  return (
    <MessageSquareMore className="size-4 shrink-0 text-muted-foreground" />
  );
}

// Renders all open flat dynamic tabs inside the right side-pane header strip.
export function SidePaneDynamicTabStrip(props: SidePaneDynamicTabStripProps) {
  const { t } = useTranslation();
  const pendingSideChatApprovalByThreadId = useThreadActivityStore(
    (state) => state.pendingSideChatApprovalByThreadId,
  );
  const previewByRoot = useWorkspaceFilePreviewStore((state) => state.byRoot);

  // Scrolls the newly activated tab into horizontal view inside the scrollable strip.
  useEffect(() => {
    const selector = `[data-side-pane-tab-id="${CSS.escape(props.activeSidePaneTabId)}"]`;
    const node = document.querySelector<HTMLElement>(selector);
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [props.activeSidePaneTabId]);

  const items = resolveOrderedSidePaneTabs(props, t);
  if (items.length === 0) return null;
  const sideChatTabById = new Map(
    props.sideChatTabs.map((tab) => [tab.tabId, tab]),
  );
  const fileTabById = new Map(props.fileTabs.map((tab) => [tab.tabId, tab]));

  return (
    <ClosableTabs
      value={props.activeSidePaneTabId}
      onValueChange={props.onSelectTab}
      ariaLabel={t("titlebar.toggleSidePane")}
      className="shrink-0"
      listClassName="flex-nowrap gap-1"
    >
      {items.map((item) => {
        const sideChatChildId =
          item.kind === "side-chat"
            ? sideChatTabById.get(item.tabId)?.childThreadId
            : null;
        const hasSideChatApproval = Boolean(
          sideChatChildId && pendingSideChatApprovalByThreadId[sideChatChildId],
        );
        const fileTab =
          item.kind === "file" ? fileTabById.get(item.tabId) : undefined;
        const previewTab = fileTab
          ? previewByRoot[fileTab.rootKey]?.tabs.find(
              (entry) => entry.relativePath === fileTab.relativePath,
            )
          : undefined;
        const hasUnsavedFileEdits = Boolean(
          previewTab && isTabDirty(previewTab),
        );
        return (
          <ClosableTabItem
            key={item.tabId}
            value={item.tabId}
            selected={props.activeSidePaneTabId === item.tabId}
            title={item.tooltip}
            tabTestId={item.tabTestId}
            closeTestId={item.closeTestId}
            closeAriaLabel={item.closeAriaLabel}
            dataSidePaneTabId={item.tabId}
            onClose={() => props.onCloseTab(item.tabId)}
            leading={renderTabLeadingIcon(item, props.renderSubagentTabIcon)}
            badge={
              hasSideChatApproval ? (
                <span
                  data-testid={`side-chat-approval-badge-${item.tabId}`}
                  className="size-2 shrink-0 rounded-full bg-warning"
                  aria-hidden="true"
                />
              ) : hasUnsavedFileEdits ? (
                <span
                  data-testid={`file-tab-dirty-badge-${item.tabId}`}
                  className="size-2 shrink-0 rounded-full bg-warning"
                  aria-hidden="true"
                />
              ) : item.badge ? (
                <span
                  aria-hidden="true"
                  className="shrink-0 font-mono text-xs font-semibold text-muted-foreground"
                >
                  {item.badge}
                </span>
              ) : undefined
            }
            className="min-w-16 max-w-40 shrink-0"
            contextMenu={
              <AppContextMenuContent>
                <AppContextMenuItem
                  onClick={() => props.onCloseTab(item.tabId)}
                >
                  <span>{t("sidePane.closeTab")}</span>
                </AppContextMenuItem>
                <AppContextMenuItem
                  disabled={items.length <= 1}
                  onClick={() => props.onCloseOtherTabs(item.tabId)}
                >
                  <span>{t("sidePane.closeOtherTabs")}</span>
                </AppContextMenuItem>
                <AppContextMenuItem onClick={props.onCloseAllTabs}>
                  <span>{t("sidePane.closeAllTabs")}</span>
                </AppContextMenuItem>
              </AppContextMenuContent>
            }
          >
            {item.title}
          </ClosableTabItem>
        );
      })}
    </ClosableTabs>
  );
}
