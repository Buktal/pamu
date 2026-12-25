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
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openInExternalEditor } from "@/agent/shell";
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
  resolvePlatformShellChrome,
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
  renderSubagentTabIcon,
  renderSubagentDetailPane,
  showCloseButton = true,
  showWindowControls = true,
  reservedRightSlot = "none",
  sidePaneTab,
  activeSidePaneTabId,
  subagentTabs,
  platform,
  onSelectTab,
  onCloseSubagentTab,
  onClosePane,
}: WorkspaceSidePaneViewProps) {
  const { t } = useTranslation();
  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const [tabsOverflowRight, setTabsOverflowRight] = useState(false);

  const shortcutLabel = formatShortcutLabel(TOGGLE_SIDE_PANE_SPEC, platform);
  const rightReserveClass = resolveRightHeaderReserveClass(reservedRightSlot);

  // Detects trailing horizontal overflow in narrow side panes to apply a soft right-edge fade cue.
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
    if (el.firstElementChild) {
      observer?.observe(el.firstElementChild);
    }
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);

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
