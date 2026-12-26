/**
 * Right sibling sheet shell hosting permanent `Files` and `Changes` tabs alongside up to 8 dynamic
 * closable read-only subagent detail tabs (injected via slot to keep `features/workspace` decoupled).
 */

import type { HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import {
  Bot,
  ExternalLink,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  MessageSquareMore,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openInExternalEditor } from "@/agent/shell";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button } from "@/components/Button";
import {
  ClosableTabItem,
  ClosableTabs,
  StaticTabItem,
} from "@/components/ClosableTabs";
import { EmptyState } from "@/components/EmptyState";
import { PanelRightExpandedIcon } from "@/components/icons";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import {
  resolveRightHeaderReserveClass,
  WindowControls,
} from "@/components/shell-chrome";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  type BrowserSidePaneTab,
  buildSubagentDirectoryTabId,
  resolvePlatformShellChrome,
  type SideChatSidePaneTab,
  type SidePaneTab,
  type SubagentSidePaneTab,
  useLayoutStore,
  useSettingsStore,
} from "@/state";

const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");

export type SidePaneReservedRightSlot =
  "none" | "toggle" | "window-controls" | "both";

export interface WorkspaceSidePaneProps {
  executionRoot: ExecutionRootContext | null;
  filesSlot?: ReactNode;
  changesSlot?: ReactNode;
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode;
  renderSubagentDetailPane?: (tab: SubagentSidePaneTab) => ReactNode;
  renderSubagentDirectoryPane?: (threadId: string) => ReactNode;
  renderSideChatPane?: (tab: SideChatSidePaneTab) => ReactNode;
  renderBrowserPane?: (tab: BrowserSidePaneTab) => ReactNode;
  showCloseButton?: boolean;
  showWindowControls?: boolean;
  reservedRightSlot?: SidePaneReservedRightSlot;
}

// Placeholder empty body rendered for Files / Changes tabs when no workspace or slot view is mounted.
function SidePanePlaceholder({
  tab,
  executionRoot,
}: {
  tab: SidePaneTab;
  executionRoot: ExecutionRootContext | null;
}) {
  const { t } = useTranslation();
  const Icon = tab === "files" ? FolderTree : GitCompareArrows;

  if (!executionRoot) {
    return (
      <EmptyState
        compact
        data-testid="side-pane-empty-workspace"
        icon={<FolderOpen className="size-4" />}
        title={t("sidePane.noWorkspaceTitle")}
        description={t("sidePane.noWorkspaceDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <EmptyState
      compact
      data-testid={`side-pane-placeholder-${tab}`}
      icon={<Icon className="size-4" />}
      title={
        tab === "files"
          ? t("sidePane.filesEmptyTitle")
          : t("sidePane.changesEmptyTitle")
      }
      description={
        tab === "files"
          ? t("sidePane.filesEmptyDescription", {
              name: executionRoot.workspaceName,
            })
          : t("sidePane.changesEmptyDescription", {
              name: executionRoot.workspaceName,
            })
      }
      action={
        <StatusBadge
          tone="neutral"
          title={executionRoot.executionPath}
          className="max-w-full gap-1.5 px-2 py-1 font-normal"
        >
          <span className="truncate">{executionRoot.workspaceName}</span>
          {executionRoot.isGitRepo && executionRoot.gitBranch ? (
            <>
              <span className="text-subtle-foreground">/</span>
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate font-mono">
                {executionRoot.gitBranch}
              </span>
            </>
          ) : null}
        </StatusBadge>
      }
      className="min-h-0 flex-1"
    />
  );
}

export interface WorkspaceSidePaneViewProps extends WorkspaceSidePaneProps {
  sidePaneTab: SidePaneTab;
  activeSidePaneTabId: string;
  subagentTabs: readonly SubagentSidePaneTab[];
  sideChatTabs: readonly SideChatSidePaneTab[];
  browserTabs: readonly BrowserSidePaneTab[];
  subagentDirectoryThreadId: string | null;
  platform: HostPlatform;
  onSelectTab: (tabId: string) => void;
  onCloseSubagentTab: (tabId: string) => void;
  onCloseSideChatTab: (tabId: string) => void;
  onOpenBrowserTab: () => void;
  onCloseBrowserTab: (tabId: string) => void;
  onCloseSubagentDirectoryTab: () => void;
  onClosePane: () => void;
}

// Right-aligned header controls for opening a browser tab, external editor, and pane close/window chrome.
function SidePaneHeaderActions({
  executionRoot,
  showCloseButton,
  showWindowControls,
  shortcutLabel,
  onOpenBrowserTab,
  onClosePane,
}: {
  executionRoot: ExecutionRootContext | null;
  showCloseButton: boolean;
  showWindowControls: boolean;
  shortcutLabel: string;
  onOpenBrowserTab: () => void;
  onClosePane: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              data-testid="side-pane-open-browser"
              aria-label={t("browserPreview.newTab")}
              onClick={onOpenBrowserTab}
              className="text-muted-foreground hover:text-foreground"
            />
          }
        >
          <Globe />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("browserPreview.newTab")}</span>
        </AppTooltipContent>
      </Tooltip>
      {executionRoot && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                data-testid="side-pane-open-external-editor"
                aria-label={t("sidePane.openInExternalEditor")}
                onClick={() => {
                  void openInExternalEditor({
                    workspaceId: executionRoot.workspaceId,
                    worktreePath: executionRoot.worktreePath,
                  }).catch((error) => {
                    appToast.errorFromUnknown(
                      error,
                      "errors.openExternalEditorFailed",
                    );
                  });
                }}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <ExternalLink />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">
              {t("sidePane.openInExternalEditor")}
            </span>
          </AppTooltipContent>
        </Tooltip>
      )}
      {showCloseButton && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                data-testid="side-pane-close"
                aria-label={t("sidePane.close")}
                aria-pressed
                onClick={onClosePane}
                className="bg-selected text-foreground hover:bg-hover"
              />
            }
          >
            <PanelRightExpandedIcon />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">
              {t("sidePane.close")} ({shortcutLabel})
            </span>
          </AppTooltipContent>
        </Tooltip>
      )}
      {showWindowControls && <WindowControls />}
    </div>
  );
}

// Renders closable subagent directory, subagent, side-chat, and browser tab items inside the header strip.
function SidePaneDynamicTabItems({
  resolvedTabId,
  directoryTabId,
  subagentDirectoryThreadId,
  subagentTabs,
  sideChatTabs,
  browserTabs,
  renderSubagentTabIcon,
  onCloseSubagentDirectoryTab,
  onCloseSubagentTab,
  onCloseSideChatTab,
  onCloseBrowserTab,
}: {
  resolvedTabId: string;
  directoryTabId: string | null;
  subagentDirectoryThreadId: string | null;
  subagentTabs: readonly SubagentSidePaneTab[];
  sideChatTabs: readonly SideChatSidePaneTab[];
  browserTabs: readonly BrowserSidePaneTab[];
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode;
  onCloseSubagentDirectoryTab: () => void;
  onCloseSubagentTab: (tabId: string) => void;
  onCloseSideChatTab: (tabId: string) => void;
  onCloseBrowserTab: (tabId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {directoryTabId && subagentDirectoryThreadId && (
        <ClosableTabItem
          key={directoryTabId}
          value={directoryTabId}
          selected={resolvedTabId === directoryTabId}
          title={t("subagents.directoryTitle")}
          tabTestId="side-pane-tab-subagent-directory"
          closeTestId="side-pane-close-subagent-directory"
          closeAriaLabel={t("subagents.closeTabAria", {
            title: t("subagents.directoryTitle"),
          })}
          onClose={onCloseSubagentDirectoryTab}
          leading={
            <AgentAvatar
              color="slate"
              motionPaused
              className="size-4 shrink-0"
            />
          }
          className="min-w-0 max-w-36"
        >
          {t("subagents.directoryTitle")}
        </ClosableTabItem>
      )}
      {subagentTabs.map((tab) => (
        <ClosableTabItem
          key={tab.tabId}
          value={tab.tabId}
          selected={resolvedTabId === tab.tabId}
          title={tab.title}
          tabTestId={`side-pane-tab-subagent-${tab.subagentId}`}
          closeTestId={`side-pane-close-subagent-${tab.subagentId}`}
          closeAriaLabel={t("subagents.closeTabAria", { title: tab.title })}
          onClose={() => onCloseSubagentTab(tab.tabId)}
          leading={
            renderSubagentTabIcon ? (
              renderSubagentTabIcon(tab)
            ) : (
              <Bot className="size-4 shrink-0 text-info-surface-foreground" />
            )
          }
          className="min-w-0 max-w-36"
        >
          {tab.title}
        </ClosableTabItem>
      ))}
      {sideChatTabs.map((tab) => (
        <ClosableTabItem
          key={tab.tabId}
          value={tab.tabId}
          selected={resolvedTabId === tab.tabId}
          title={tab.title}
          tabTestId={`side-pane-tab-side-chat-${tab.tabId}`}
          closeTestId={`side-pane-close-side-chat-${tab.tabId}`}
          closeAriaLabel={t("sideChat.closeTabAria", { title: tab.title })}
          onClose={() => onCloseSideChatTab(tab.tabId)}
          leading={
            <MessageSquareMore className="size-4 shrink-0 text-muted-foreground" />
          }
          className="min-w-0 max-w-36"
        >
          {tab.title}
        </ClosableTabItem>
      ))}
      {browserTabs.map((tab) => {
        const displayTitle = tab.title || t("browserPreview.defaultTabTitle");
        return (
          <ClosableTabItem
            key={tab.tabId}
            value={tab.tabId}
            selected={resolvedTabId === tab.tabId}
            title={displayTitle}
            tabTestId={`side-pane-tab-browser-${tab.tabId}`}
            closeTestId={`side-pane-close-browser-${tab.tabId}`}
            closeAriaLabel={t("browserPreview.closeTabAria", {
              title: displayTitle,
            })}
            onClose={() => onCloseBrowserTab(tab.tabId)}
            leading={
              <Globe className="size-3.5 shrink-0 text-muted-foreground" />
            }
            className="min-w-0 max-w-36"
          >
            {displayTitle}
          </ClosableTabItem>
        );
      })}
    </>
  );
}

// Pure controlled presentation for the right sibling workspace sheet and multi-tab header.
export function WorkspaceSidePaneView({
  executionRoot,
  filesSlot,
  changesSlot,
  renderSubagentTabIcon,
  renderSubagentDetailPane,
  renderSubagentDirectoryPane,
  renderSideChatPane,
  renderBrowserPane,
  showCloseButton = true,
  showWindowControls = true,
  reservedRightSlot = "none",
  sidePaneTab,
  activeSidePaneTabId,
  subagentTabs,
  sideChatTabs,
  browserTabs,
  subagentDirectoryThreadId,
  platform,
  onSelectTab,
  onCloseSubagentTab,
  onCloseSideChatTab,
  onOpenBrowserTab,
  onCloseBrowserTab,
  onCloseSubagentDirectoryTab,
  onClosePane,
}: WorkspaceSidePaneViewProps) {
  const { t } = useTranslation();
  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const [tabsOverflowRight, setTabsOverflowRight] = useState(false);

  const shortcutLabel = formatShortcutLabel(TOGGLE_SIDE_PANE_SPEC, platform);
  const rightReserveClass = resolveRightHeaderReserveClass(reservedRightSlot);

  useEffect(() => {
    const el = tabStripRef.current;
    if (!el) return;
    const update = () => {
      setTabsOverflowRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 2);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);

  const directoryTabId = subagentDirectoryThreadId
    ? buildSubagentDirectoryTabId(subagentDirectoryThreadId)
    : null;
  const activeSubagentTab =
    subagentTabs.find((tab) => tab.tabId === activeSidePaneTabId) ?? null;
  const activeSideChatTab =
    sideChatTabs.find((tab) => tab.tabId === activeSidePaneTabId) ?? null;
  const activeBrowserTab =
    browserTabs.find((tab) => tab.tabId === activeSidePaneTabId) ?? null;
  const isDirectoryActive =
    directoryTabId !== null && activeSidePaneTabId === directoryTabId;
  const resolvedTabId = activeSubagentTab
    ? activeSubagentTab.tabId
    : activeSideChatTab
      ? activeSideChatTab.tabId
      : activeBrowserTab
        ? activeBrowserTab.tabId
        : isDirectoryActive && directoryTabId
          ? directoryTabId
          : activeSidePaneTabId === "changes" ||
              (activeSidePaneTabId !== "files" && sidePaneTab === "changes")
            ? "changes"
            : "files";

  const shellChrome = resolvePlatformShellChrome(platform);

  return (
    <aside
      data-testid="workspace-side-pane"
      aria-label={t("titlebar.toggleSidePane")}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-[0.5px] border-border bg-background text-foreground shadow-xs",
        shellChrome.sheetRadiusClass,
      )}
    >
      <div
        data-testid="side-pane-body-frame"
        className="flex h-full min-h-0 w-[var(--pamu-pane-locked-width,100%)] shrink-0 flex-col overflow-hidden"
      >
        <header
          data-tauri-drag-region
          className={cn(
            "flex h-12 w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-2 select-none",
            rightReserveClass,
          )}
        >
          <div
            ref={tabStripRef}
            className={cn(
              "pamu-scrollbar-hidden flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1",
              tabsOverflowRight && "pamu-sidebar-fade-mask",
            )}
          >
            <ClosableTabs
              value={resolvedTabId}
              onValueChange={onSelectTab}
              ariaLabel={t("titlebar.toggleSidePane")}
              className="min-w-0"
              listClassName="flex-nowrap gap-1"
            >
              <StaticTabItem
                value="files"
                selected={resolvedTabId === "files"}
                tabTestId="side-pane-tab-files"
              >
                <FolderTree className="size-4 shrink-0" />
                <span>{t("sidePane.tabFiles")}</span>
              </StaticTabItem>
              <StaticTabItem
                value="changes"
                selected={resolvedTabId === "changes"}
                tabTestId="side-pane-tab-changes"
              >
                <GitCompareArrows className="size-4 shrink-0" />
                <span>{t("sidePane.tabChanges")}</span>
              </StaticTabItem>
              <SidePaneDynamicTabItems
                resolvedTabId={resolvedTabId}
                directoryTabId={directoryTabId}
                subagentDirectoryThreadId={subagentDirectoryThreadId}
                subagentTabs={subagentTabs}
                sideChatTabs={sideChatTabs}
                browserTabs={browserTabs}
                renderSubagentTabIcon={renderSubagentTabIcon}
                onCloseSubagentDirectoryTab={onCloseSubagentDirectoryTab}
                onCloseSubagentTab={onCloseSubagentTab}
                onCloseSideChatTab={onCloseSideChatTab}
                onCloseBrowserTab={onCloseBrowserTab}
              />
            </ClosableTabs>
            <div data-tauri-drag-region className="h-8 min-w-4 flex-1" />
          </div>
          <SidePaneHeaderActions
            executionRoot={executionRoot}
            showCloseButton={showCloseButton}
            showWindowControls={showWindowControls}
            shortcutLabel={shortcutLabel}
            onOpenBrowserTab={onOpenBrowserTab}
            onClosePane={onClosePane}
          />
        </header>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {activeSubagentTab
            ? (renderSubagentDetailPane?.(activeSubagentTab) ?? null)
            : activeSideChatTab
              ? (renderSideChatPane?.(activeSideChatTab) ?? null)
              : activeBrowserTab
                ? (renderBrowserPane?.(activeBrowserTab) ?? null)
                : isDirectoryActive && subagentDirectoryThreadId
                  ? (renderSubagentDirectoryPane?.(subagentDirectoryThreadId) ??
                    null)
                  : resolvedTabId === "files"
                    ? (filesSlot ?? (
                        <SidePanePlaceholder
                          tab="files"
                          executionRoot={executionRoot}
                        />
                      ))
                    : (changesSlot ?? (
                        <SidePanePlaceholder
                          tab="changes"
                          executionRoot={executionRoot}
                        />
                      ))}
        </div>
      </div>
    </aside>
  );
}

// Right sibling rounded workspace sheet connected to layout and host settings stores.
export function WorkspaceSidePane(props: WorkspaceSidePaneProps) {
  const { t } = useTranslation();
  const sidePaneTab = useLayoutStore((state) => state.sidePaneTab);
  const activeSidePaneTabId = useLayoutStore(
    (state) => state.activeSidePaneTabId,
  );
  const subagentTabs = useLayoutStore((state) => state.subagentTabs);
  const sideChatTabs = useLayoutStore((state) => state.sideChatTabs);
  const browserTabs = useLayoutStore((state) => state.browserTabs);
  const subagentDirectoryThreadId = useLayoutStore(
    (state) => state.subagentDirectoryThreadId,
  );
  const setActiveSidePaneTabId = useLayoutStore(
    (state) => state.setActiveSidePaneTabId,
  );
  const closeSubagentTab = useLayoutStore((state) => state.closeSubagentTab);
  const closeSideChatTab = useLayoutStore((state) => state.closeSideChatTab);
  const openBrowserTab = useLayoutStore((state) => state.openBrowserTab);
  const closeBrowserTab = useLayoutStore((state) => state.closeBrowserTab);
  const closeSubagentDirectoryTab = useLayoutStore(
    (state) => state.closeSubagentDirectoryTab,
  );
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  return (
    <WorkspaceSidePaneView
      {...props}
      sidePaneTab={sidePaneTab}
      activeSidePaneTabId={activeSidePaneTabId}
      subagentTabs={subagentTabs}
      sideChatTabs={sideChatTabs}
      browserTabs={browserTabs}
      subagentDirectoryThreadId={subagentDirectoryThreadId}
      platform={platform}
      onSelectTab={setActiveSidePaneTabId}
      onCloseSubagentTab={closeSubagentTab}
      onCloseSideChatTab={closeSideChatTab}
      onOpenBrowserTab={() =>
        openBrowserTab({ title: t("browserPreview.defaultTabTitle") })
      }
      onCloseBrowserTab={closeBrowserTab}
      onCloseSubagentDirectoryTab={closeSubagentDirectoryTab}
      onClosePane={() => setSidePaneOpen(false)}
    />
  );
}
