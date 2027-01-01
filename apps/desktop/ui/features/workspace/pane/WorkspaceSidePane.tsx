/**
 * Single-layer dynamic right sibling sheet hosting on-demand `Files`, `Changes`, `File`, `Diff`,
 * `Browser`, `Subagent` directory/detail, and `Side chat` tabs behind a `⌄` overview popover,
 * `+` new-tab launcher, and Full View toggle.
 */
import type { HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import {
  FolderOpen,
  FolderTree,
  GitCompareArrows,
  Maximize2,
  MessageSquare,
  Minimize2,
  Plus,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState } from "@/components/EmptyState";
import { PanelRightExpandedIcon } from "@/components/icons";
import { useHorizontalScrollFade } from "@/components/motion";
import {
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  type HeaderReservedLeftSlot,
  resolveLeftHeaderReserveClass,
  resolveRightHeaderReserveClass,
  WindowControls,
} from "@/components/shell-chrome";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  type BrowserSidePaneTab,
  buildSubagentDirectoryTabId,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  MAX_OPEN_FILE_TABS,
  NEW_TAB_SIDE_PANE_ID,
  type RecentClosedSidePaneTab,
  resolvePlatformShellChrome,
  type SideChatSidePaneTab,
  type SidePaneTab,
  type SubagentSidePaneTab,
  useLayoutStore,
  useSettingsStore,
} from "@/state";
import { SidePaneDynamicTabStrip } from "./SidePaneDynamicTabStrip";
import { SidePaneTabOverview } from "./SidePaneTabOverview";
import { useDirtyFileTabCloseGuard } from "./useDirtyFileTabCloseGuard";

const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");

export type SidePaneReservedRightSlot =
  "none" | "toggle" | "window-controls" | "both";

export interface WorkspaceSidePaneProps {
  executionRoot: ExecutionRootContext | null;
  filesSlot?: ReactNode;
  changesSlot?: ReactNode;
  renderFileTabPane?: (tab: FileSidePaneTab) => ReactNode;
  renderDiffTabPane?: (tab: DiffSidePaneTab) => ReactNode;
  renderNewTabLauncher?: () => ReactNode;
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode;
  renderSubagentDetailPane?: (tab: SubagentSidePaneTab) => ReactNode;
  renderSubagentDirectoryPane?: (threadId: string) => ReactNode;
  renderSideChatPane?: (tab: SideChatSidePaneTab) => ReactNode;
  renderBrowserPane?: (tab: BrowserSidePaneTab) => ReactNode;
  showCloseButton?: boolean;
  showWindowControls?: boolean;
  reservedLeftSlot?: HeaderReservedLeftSlot;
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
      className="min-h-0 flex-1"
    />
  );
}

export interface WorkspaceSidePaneViewProps extends WorkspaceSidePaneProps {
  activeSidePaneTabId: string;
  sidePaneTabOrder: readonly string[];
  fileTabs: readonly FileSidePaneTab[];
  diffTabs: readonly DiffSidePaneTab[];
  recentClosedTabs: readonly RecentClosedSidePaneTab[];
  subagentTabs: readonly SubagentSidePaneTab[];
  sideChatTabs: readonly SideChatSidePaneTab[];
  browserTabs: readonly BrowserSidePaneTab[];
  subagentDirectoryThreadId: string | null;
  builtinTabOpenedAt: Partial<
    Record<"files" | "changes" | "subagent-dir", number>
  >;
  sidePaneFullView: boolean;
  platform: HostPlatform;
  onSelectTab: (tabId: string) => void;
  onOpenNewTabLauncher: () => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseAllTabs: () => void;
  onReopenClosedTab: (closedId: string) => void;
  onToggleFullView: () => void;
  onReturnToConversation: () => void;
  onClosePane: () => void;
}

// Shared tooltip-wrapped `+` button used inline in the strip and in the trailing overflow slot.
function NewTabIconButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid="side-pane-new-tab-button"
            aria-label={t("sidePane.newTab")}
            onClick={onClick}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          />
        }
      >
        <Plus />
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">{t("sidePane.newTab")}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Trailing controls: overflow `+`, Full View toggle, and optional standalone pane close/window chrome.
function SidePaneHeaderActions({
  showOverflowNewTab,
  sidePaneFullView,
  showCloseButton,
  showWindowControls,
  shortcutLabel,
  isMac,
  onOpenNewTabLauncher,
  onToggleFullView,
  onClosePane,
}: {
  showOverflowNewTab: boolean;
  sidePaneFullView: boolean;
  showCloseButton: boolean;
  showWindowControls: boolean;
  shortcutLabel: string;
  isMac: boolean;
  onOpenNewTabLauncher: () => void;
  onToggleFullView: () => void;
  onClosePane: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      {showOverflowNewTab && (
        <NewTabIconButton onClick={onOpenNewTabLauncher} />
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              data-testid="side-pane-full-view-toggle"
              aria-label={t(
                sidePaneFullView
                  ? "sidePane.exitFullView"
                  : "sidePane.enterFullView",
              )}
              aria-pressed={sidePaneFullView}
              onClick={onToggleFullView}
              className="text-muted-foreground hover:text-foreground"
            />
          }
        >
          {sidePaneFullView ? <Minimize2 /> : <Maximize2 />}
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">
            {t(
              sidePaneFullView
                ? "sidePane.exitFullView"
                : "sidePane.enterFullView",
            )}
          </span>
        </AppTooltipContent>
      </Tooltip>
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
            <ShortcutTooltipContent
              label={t("sidePane.close")}
              shortcut={shortcutLabel}
              isMac={isMac}
            />
          </AppTooltipContent>
        </Tooltip>
      )}
      {showWindowControls && <WindowControls />}
    </div>
  );
}

// Resolves and renders the body matching the currently active side-pane tab.
function WorkspaceSidePaneBody(props: WorkspaceSidePaneViewProps) {
  const directoryTabId = props.subagentDirectoryThreadId
    ? buildSubagentDirectoryTabId(props.subagentDirectoryThreadId)
    : null;
  const activeFileTab =
    props.fileTabs.find((tab) => tab.tabId === props.activeSidePaneTabId) ??
    null;
  const activeDiffTab =
    props.diffTabs.find((tab) => tab.tabId === props.activeSidePaneTabId) ??
    null;
  const activeSubagentTab =
    props.subagentTabs.find((tab) => tab.tabId === props.activeSidePaneTabId) ??
    null;
  const activeSideChatTab =
    props.sideChatTabs.find((tab) => tab.tabId === props.activeSidePaneTabId) ??
    null;
  const activeBrowserTab =
    props.browserTabs.find((tab) => tab.tabId === props.activeSidePaneTabId) ??
    null;
  const isDirectoryActive =
    directoryTabId !== null && props.activeSidePaneTabId === directoryTabId;
  const isLauncherActive =
    props.activeSidePaneTabId === NEW_TAB_SIDE_PANE_ID ||
    props.sidePaneTabOrder.length === 0;

  if (activeFileTab) return props.renderFileTabPane?.(activeFileTab) ?? null;
  if (activeDiffTab) return props.renderDiffTabPane?.(activeDiffTab) ?? null;
  if (activeSubagentTab) {
    return props.renderSubagentDetailPane?.(activeSubagentTab) ?? null;
  }
  if (activeSideChatTab) {
    return props.renderSideChatPane?.(activeSideChatTab) ?? null;
  }
  if (activeBrowserTab) {
    return props.renderBrowserPane?.(activeBrowserTab) ?? null;
  }
  if (isDirectoryActive && props.subagentDirectoryThreadId) {
    return (
      props.renderSubagentDirectoryPane?.(props.subagentDirectoryThreadId) ??
      null
    );
  }
  if (!isLauncherActive && props.activeSidePaneTabId === "files") {
    return (
      props.filesSlot ?? (
        <SidePanePlaceholder tab="files" executionRoot={props.executionRoot} />
      )
    );
  }
  if (!isLauncherActive && props.activeSidePaneTabId === "changes") {
    return (
      props.changesSlot ?? (
        <SidePanePlaceholder
          tab="changes"
          executionRoot={props.executionRoot}
        />
      )
    );
  }
  return props.renderNewTabLauncher?.() ?? null;
}

// Pure controlled presentation for the single-layer dynamic right sibling workspace sheet.
export function WorkspaceSidePaneView(props: WorkspaceSidePaneViewProps) {
  const { t } = useTranslation();
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );

  const shortcutLabel = formatShortcutLabel(
    TOGGLE_SIDE_PANE_SPEC,
    props.platform,
    shortcutOverrides,
  );
  const leftReserveClass = resolveLeftHeaderReserveClass(
    props.reservedLeftSlot ?? "none",
    props.platform === "macos",
  );
  const rightReserveClass = resolveRightHeaderReserveClass(
    props.reservedRightSlot ?? "none",
  );

  const tabCount = props.sidePaneTabOrder.length;
  const {
    scrollRef: tabStripRef,
    fadeLeft: tabsOverflowLeft,
    fadeRight: tabsOverflowRight,
  } = useHorizontalScrollFade({
    deps: [tabCount],
    observeChildSelector: '[role="tablist"]',
  });

  const shellChrome = resolvePlatformShellChrome(props.platform);

  return (
    <aside
      data-shell-region="workspace-side-pane"
      data-testid="workspace-side-pane"
      aria-label={t("titlebar.toggleSidePane")}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-[0.5px] border-border bg-background text-foreground",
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
            "flex h-12 w-full min-w-0 shrink-0 items-center justify-between gap-1 border-b border-border/50 px-2 select-none",
            leftReserveClass,
            rightReserveClass,
          )}
        >
          <SidePaneTabOverview
            activeSidePaneTabId={props.activeSidePaneTabId}
            sidePaneTabOrder={props.sidePaneTabOrder}
            fileTabs={props.fileTabs}
            diffTabs={props.diffTabs}
            browserTabs={props.browserTabs}
            subagentTabs={props.subagentTabs}
            sideChatTabs={props.sideChatTabs}
            subagentDirectoryThreadId={props.subagentDirectoryThreadId}
            builtinTabOpenedAt={props.builtinTabOpenedAt}
            recentClosedTabs={props.recentClosedTabs}
            renderSubagentTabIcon={props.renderSubagentTabIcon}
            onSelectTab={props.onSelectTab}
            onCloseTab={props.onCloseTab}
            onReopenClosedTab={props.onReopenClosedTab}
          />

          {props.sidePaneFullView && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="side-pane-return-to-conversation"
              onClick={props.onReturnToConversation}
              className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-muted-foreground hover:text-foreground"
            >
              <MessageSquare className="size-3.5" />
              <span>{t("sidePane.conversationChip")}</span>
            </Button>
          )}

          <div
            ref={tabStripRef}
            data-fade-left={String(tabsOverflowLeft)}
            data-fade-right={String(tabsOverflowRight)}
            className="pamu-scrollbar-hidden pamu-scroll-fade-x flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1"
          >
            <SidePaneDynamicTabStrip
              activeSidePaneTabId={props.activeSidePaneTabId}
              sidePaneTabOrder={props.sidePaneTabOrder}
              fileTabs={props.fileTabs}
              diffTabs={props.diffTabs}
              browserTabs={props.browserTabs}
              subagentTabs={props.subagentTabs}
              sideChatTabs={props.sideChatTabs}
              subagentDirectoryThreadId={props.subagentDirectoryThreadId}
              renderSubagentTabIcon={props.renderSubagentTabIcon}
              onSelectTab={props.onSelectTab}
              onCloseTab={props.onCloseTab}
              onCloseOtherTabs={props.onCloseOtherTabs}
              onCloseAllTabs={props.onCloseAllTabs}
            />
            {!tabsOverflowRight && (
              <NewTabIconButton onClick={props.onOpenNewTabLauncher} />
            )}
            <div data-tauri-drag-region className="h-8 min-w-4 flex-1" />
          </div>

          <SidePaneHeaderActions
            showOverflowNewTab={tabsOverflowRight}
            sidePaneFullView={props.sidePaneFullView}
            showCloseButton={props.showCloseButton ?? true}
            showWindowControls={props.showWindowControls ?? true}
            shortcutLabel={shortcutLabel}
            isMac={props.platform === "macos"}
            onOpenNewTabLauncher={props.onOpenNewTabLauncher}
            onToggleFullView={props.onToggleFullView}
            onClosePane={props.onClosePane}
          />
        </header>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <WorkspaceSidePaneBody {...props} />
        </div>
      </div>
    </aside>
  );
}

// Right sibling rounded workspace sheet connected to layout and host settings stores.
export function WorkspaceSidePane(props: WorkspaceSidePaneProps) {
  const activeSidePaneTabId = useLayoutStore(
    (state) => state.activeSidePaneTabId,
  );
  const sidePaneTabOrder = useLayoutStore((state) => state.sidePaneTabOrder);
  const fileTabs = useLayoutStore((state) => state.fileTabs);
  const diffTabs = useLayoutStore((state) => state.diffTabs);
  const recentClosedTabs = useLayoutStore((state) => state.recentClosedTabs);
  const subagentTabs = useLayoutStore((state) => state.subagentTabs);
  const sideChatTabs = useLayoutStore((state) => state.sideChatTabs);
  const browserTabs = useLayoutStore((state) => state.browserTabs);
  const subagentDirectoryThreadId = useLayoutStore(
    (state) => state.subagentDirectoryThreadId,
  );
  const builtinTabOpenedAt = useLayoutStore(
    (state) => state.builtinTabOpenedAt,
  );
  const sidePaneFullView = useLayoutStore((state) => state.sidePaneFullView);
  const setActiveSidePaneTabId = useLayoutStore(
    (state) => state.setActiveSidePaneTabId,
  );
  const openNewTabLauncher = useLayoutStore(
    (state) => state.openNewTabLauncher,
  );
  const closeSidePaneTab = useLayoutStore((state) => state.closeSidePaneTab);
  const closeOtherSidePaneTabs = useLayoutStore(
    (state) => state.closeOtherSidePaneTabs,
  );
  const closeAllSidePaneTabs = useLayoutStore(
    (state) => state.closeAllSidePaneTabs,
  );
  const reopenClosedSidePaneTab = useLayoutStore(
    (state) => state.reopenClosedSidePaneTab,
  );
  const toggleSidePaneFullView = useLayoutStore(
    (state) => state.toggleSidePaneFullView,
  );
  const setFullViewSurface = useLayoutStore(
    (state) => state.setFullViewSurface,
  );
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const closeGuard = useDirtyFileTabCloseGuard({
    fileTabs,
    onCloseTab: closeSidePaneTab,
    onCloseOtherTabs: closeOtherSidePaneTabs,
    onCloseAllTabs: closeAllSidePaneTabs,
  });
  const { t } = useTranslation();
  const dirtyTabs = closeGuard.pendingClose?.dirtyTabs ?? [];

  return (
    <>
      <WorkspaceSidePaneView
        {...props}
        activeSidePaneTabId={activeSidePaneTabId}
        sidePaneTabOrder={sidePaneTabOrder}
        fileTabs={fileTabs}
        diffTabs={diffTabs}
        recentClosedTabs={recentClosedTabs}
        subagentTabs={subagentTabs}
        sideChatTabs={sideChatTabs}
        browserTabs={browserTabs}
        subagentDirectoryThreadId={subagentDirectoryThreadId}
        builtinTabOpenedAt={builtinTabOpenedAt}
        sidePaneFullView={sidePaneFullView}
        platform={platform}
        onSelectTab={setActiveSidePaneTabId}
        onOpenNewTabLauncher={openNewTabLauncher}
        onCloseTab={closeGuard.guardedCloseTab}
        onCloseOtherTabs={closeGuard.guardedCloseOtherTabs}
        onCloseAllTabs={closeGuard.guardedCloseAllTabs}
        onReopenClosedTab={(closedId) => {
          if (reopenClosedSidePaneTab(closedId) === "limit_reached") {
            appToast.error(
              t("files.dirtyTabLimitReached", { max: MAX_OPEN_FILE_TABS }),
            );
          }
        }}
        onToggleFullView={toggleSidePaneFullView}
        onReturnToConversation={() => setFullViewSurface("conversation")}
        onClosePane={() => setSidePaneOpen(false)}
      />
      <ConfirmDialog
        open={closeGuard.pendingClose !== null}
        onOpenChange={(open) => {
          if (!open) closeGuard.cancelPendingClose();
        }}
        tone="warning"
        contentTestId="dirty-file-tab-close-dialog"
        title={t("files.closeDirtyTabTitle")}
        description={
          dirtyTabs.length === 1
            ? t("files.closeDirtyTabDescription", { name: dirtyTabs[0].title })
            : t("files.closeDirtyTabsDescription", { count: dirtyTabs.length })
        }
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={closeGuard.cancelPendingClose}
            >
              {t("files.keepEditing")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="dirty-file-tab-close-confirm"
              onClick={closeGuard.confirmPendingClose}
            >
              {t("files.discardAndClose")}
            </Button>
          </>
        }
      />
    </>
  );
}
