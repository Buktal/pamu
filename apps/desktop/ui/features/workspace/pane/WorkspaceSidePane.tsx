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
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openInExternalEditor } from "@/agent/shell";
import { Button } from "@/components/Button";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { EmptyState } from "@/components/EmptyState";
import { PanelRightExpandedIcon } from "@/components/icons";
import { AppTooltipContent } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { WindowControls } from "@/components/WindowControls";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  resolvePlatformShellChrome,
  type SidePaneTab,
  type SubagentSidePaneTab,
  useLayoutStore,
  useSettingsStore,
} from "@/state";

const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");

export interface WorkspaceSidePaneProps {
  executionRoot: ExecutionRootContext | null;
  filesSlot?: ReactNode;
  changesSlot?: ReactNode;
  renderSubagentDetailPane?: (tab: SubagentSidePaneTab) => ReactNode;
  showWindowControls?: boolean;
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
          ) : (
            <>
              <span className="text-subtle-foreground">·</span>
              <span className="shrink-0">{t("sidePane.plainFolderHint")}</span>
            </>
          )}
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
  platform: HostPlatform;
  onSelectTab: (tabId: string) => void;
  onCloseSubagentTab: (tabId: string) => void;
  onClosePane: () => void;
}

// Pure controlled presentation for the right sibling workspace sheet and multi-tab header.
export function WorkspaceSidePaneView({
  executionRoot,
  filesSlot,
  changesSlot,
  renderSubagentDetailPane,
  showWindowControls = true,
  sidePaneTab,
  activeSidePaneTabId,
  subagentTabs,
  platform,
  onSelectTab,
  onCloseSubagentTab,
  onClosePane,
}: WorkspaceSidePaneViewProps) {
  const { t } = useTranslation();

  const shortcutLabel = formatShortcutKeys(
    TOGGLE_SIDE_PANE_SPEC,
    platform,
  ).join("+");

  const activeSubagentTab =
    subagentTabs.find((tab) => tab.tabId === activeSidePaneTabId) ?? null;
  const resolvedTabId = activeSubagentTab
    ? activeSubagentTab.tabId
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
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border border-border-subtle bg-background text-foreground",
        shellChrome.sheetRadiusClass,
      )}
    >
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 select-none">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
          <ClosableTabs
            value={resolvedTabId}
            onValueChange={onSelectTab}
            ariaLabel={t("titlebar.toggleSidePane")}
            className="min-w-0"
            listClassName="flex-nowrap gap-1"
          >
            <TabsTrigger
              value="files"
              data-testid="side-pane-tab-files"
              className={cn(
                "h-7 shrink-0 cursor-pointer gap-1.5 rounded-md border-0 px-2.5 text-sm font-medium shadow-none transition-colors after:hidden focus-visible:ring-1 focus-visible:ring-ring data-active:shadow-none",
                resolvedTabId === "files"
                  ? "bg-selected text-foreground"
                  : "bg-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <FolderTree className="size-3.5 shrink-0" />
              <span>{t("sidePane.tabFiles")}</span>
            </TabsTrigger>

            <TabsTrigger
              value="changes"
              data-testid="side-pane-tab-changes"
              className={cn(
                "h-7 shrink-0 cursor-pointer gap-1.5 rounded-md border-0 px-2.5 text-sm font-medium shadow-none transition-colors after:hidden focus-visible:ring-1 focus-visible:ring-ring data-active:shadow-none",
                resolvedTabId === "changes"
                  ? "bg-selected text-foreground"
                  : "bg-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <GitCompareArrows className="size-3.5 shrink-0" />
              <span>{t("sidePane.tabChanges")}</span>
            </TabsTrigger>

            {subagentTabs.map((tab) => (
              <ClosableTabItem
                key={tab.tabId}
                value={tab.tabId}
                selected={resolvedTabId === tab.tabId}
                title={tab.title}
                tabTestId={`side-pane-tab-subagent-${tab.subagentId}`}
                closeTestId={`side-pane-close-subagent-${tab.subagentId}`}
                closeAriaLabel={t("subagents.closeTabAria", {
                  title: tab.title,
                })}
                onClose={() => onCloseSubagentTab(tab.tabId)}
                className="max-w-44"
              >
                <Bot className="size-3.5 shrink-0 text-info" />
                <span className="truncate">{tab.title}</span>
              </ClosableTabItem>
            ))}
          </ClosableTabs>

          {/* Native Tauri drag region fills the remaining header strip space. */}
          <div data-tauri-drag-region className="h-8 min-w-4 flex-1" />
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {executionRoot && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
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
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="side-pane-close"
                  aria-label={t("sidePane.close")}
                  onClick={onClosePane}
                  className="text-muted-foreground hover:text-foreground"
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

          {showWindowControls && <WindowControls />}
        </div>
      </header>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {activeSubagentTab
          ? (renderSubagentDetailPane?.(activeSubagentTab) ?? null)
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
    </aside>
  );
}

// Right sibling rounded workspace sheet connected to layout and host settings stores.
export function WorkspaceSidePane(props: WorkspaceSidePaneProps) {
  const sidePaneTab = useLayoutStore((state) => state.sidePaneTab);
  const activeSidePaneTabId = useLayoutStore(
    (state) => state.activeSidePaneTabId,
  );
  const subagentTabs = useLayoutStore((state) => state.subagentTabs);
  const setActiveSidePaneTabId = useLayoutStore(
    (state) => state.setActiveSidePaneTabId,
  );
  const closeSubagentTab = useLayoutStore((state) => state.closeSubagentTab);
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  return (
    <WorkspaceSidePaneView
      {...props}
      sidePaneTab={sidePaneTab}
      activeSidePaneTabId={activeSidePaneTabId}
      subagentTabs={subagentTabs}
      platform={platform}
      onSelectTab={setActiveSidePaneTabId}
      onCloseSubagentTab={closeSubagentTab}
      onClosePane={() => setSidePaneOpen(false)}
    />
  );
}
