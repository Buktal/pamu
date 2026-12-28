/**
 * Main canvas layout panes for the desktop shell:
 * - `ShellWorkspaceBody`: routes between Settings, first-launch Onboarding, and the workspace stage + terminal drawer.
 * - `ShellHorizontalCanvas`: pairs the floating main sheet beside the sibling `WorkspaceSidePane`.
 */
import type { ProviderCapabilities, Thread, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  MarkdownWorkspaceContext,
  type MarkdownWorkspaceContextValue,
} from "@/components/markdown";
import { useAnimatedResizablePanel } from "@/components/motion";
import { AppSpinner } from "@/components/Spinner";
import { notifySelectionQuoteLimit } from "@/components/selection-bar";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { openNativeSessionImportDialog } from "@/features/providers/session-import/sessionImportDialogStore";
import {
  MAX_TERMINAL_DRAWER_SIZE,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import { SubagentSidePaneTabIcon } from "@/features/threads/turn/SubagentSummaryRow";
import { useBrowserTabsLifecycle } from "@/features/workspace/browser/useBrowserTabsLifecycle";
import type { useWorkspaceGitSync } from "@/features/workspace/git";
import {
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  restoreWorkspaceThread,
} from "@/features/workspace/workspaceCommands";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import {
  deriveCommandTargetExecutionRoot,
  type ExecutionRootContext,
} from "@/lib/executionRoot";
import { formatSideChatTabTitle } from "@/lib/selection-quotes";
import {
  type ShellView,
  type TerminalExecutionRootRef,
  useLayoutStore,
  useSelectionQuoteStore,
  useWorkspacesQuery,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "@/state";

const RESIZABLE_HANDLE_BASE_CLASS =
  "group relative bg-transparent outline-none hover:bg-transparent focus-visible:ring-0 after:pointer-events-none after:absolute after:rounded-full after:bg-border-hover after:opacity-0 after:transition-opacity after:content-[''] hover:after:opacity-100 data-[separator=active]:after:bg-ring data-[separator=active]:after:opacity-100 focus-visible:after:bg-ring focus-visible:after:opacity-100";

const SettingsView = lazy(() =>
  import("@/features/settings/SettingsView").then((m) => ({
    default: m.SettingsView,
  })),
);
const MarketplacePage = lazy(() =>
  import("@/features/providers/marketplace/MarketplacePage").then((m) => ({
    default: m.MarketplacePage,
  })),
);
const ExternalMcpSection = lazy(() =>
  import("@/features/extensions/mcp/ExternalMcpSection").then((m) => ({
    default: m.ExternalMcpSection,
  })),
);
const SkillsSection = lazy(() =>
  import("@/features/extensions/SkillsSection").then((m) => ({
    default: m.SkillsSection,
  })),
);
const RulesSection = lazy(() =>
  import("@/features/extensions/RulesSection").then((m) => ({
    default: m.RulesSection,
  })),
);
const UsageStatsSection = lazy(() =>
  import("@/features/usage").then((m) => ({
    default: m.UsageStatsSection,
  })),
);
const OnboardingView = lazy(() =>
  import("@/features/providers/OnboardingView").then((m) => ({
    default: m.OnboardingView,
  })),
);
const TerminalDrawer = lazy(() =>
  import("@/features/terminal/TerminalDrawer").then((m) => ({
    default: m.TerminalDrawer,
  })),
);
const WorkspaceSidePane = lazy(() =>
  import("@/features/workspace/pane/WorkspaceSidePane").then((m) => ({
    default: m.WorkspaceSidePane,
  })),
);
const WorkspaceFilesPane = lazy(() =>
  import("@/features/workspace/pane/WorkspaceFilesPane").then((m) => ({
    default: m.WorkspaceFilesPane,
  })),
);
const WorkspaceChangesPane = lazy(() =>
  import("@/features/workspace/changes/WorkspaceChangesPane").then((m) => ({
    default: m.WorkspaceChangesPane,
  })),
);
const DiffWorkerPoolProvider = lazy(() =>
  import("@/components/code-view/DiffWorkerPoolProvider").then((m) => ({
    default: m.DiffWorkerPoolProvider,
  })),
);
const SubagentDetailPane = lazy(() =>
  import("@/features/threads/turn/SubagentDetailPane").then((m) => ({
    default: m.SubagentDetailPane,
  })),
);
const SubagentDirectoryPane = lazy(() =>
  import("@/features/threads/subagents").then((m) => ({
    default: m.SubagentDirectoryPane,
  })),
);
const SideChatPane = lazy(() =>
  import("@/features/threads/side-chat").then((m) => ({
    default: m.SideChatPane,
  })),
);
const BrowserPreviewPane = lazy(() =>
  import("@/features/workspace/browser/BrowserPreviewPane").then((m) => ({
    default: m.BrowserPreviewPane,
  })),
);

// Lightweight fallback shown while a lazy-split shell view or side pane chunk loads.
function ShellPaneFallback() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <AppSpinner className="size-4" />
    </div>
  );
}

// Registers window pointerup/pointercancel listeners to clear pane resize-drag state and returns cleanup.
function subscribePointerDragRelease(onRelease: () => void): () => void {
  window.addEventListener("pointerup", onRelease);
  window.addEventListener("pointercancel", onRelease);
  return () => {
    window.removeEventListener("pointerup", onRelease);
    window.removeEventListener("pointercancel", onRelease);
  };
}

export interface ShellWorkspaceBodyProps {
  activeView: ShellView;
  initialProbing: boolean;
  onboardingEngaged: boolean;
  showOnboarding: boolean;
  showTerminalDrawer: boolean;
  activeExecutionRoot: ExecutionRootContext | null;
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
  stageContent: ReactNode;
}

export interface ResolveShellTerminalRootParams {
  activeView: ShellView;
  showOnboarding: boolean;
  activeExecutionRoot: ExecutionRootContext | null;
  commandTargetRoot: TerminalExecutionRootRef | null;
  workspaces: readonly Workspace[];
}

// Resolves the execution root backing `<TerminalDrawer>`, honoring Settings/Onboarding command launches over thread roots.
export function resolveShellTerminalExecutionRoot({
  activeView,
  showOnboarding,
  activeExecutionRoot,
  commandTargetRoot,
  workspaces,
}: ResolveShellTerminalRootParams): ExecutionRootContext | null {
  if (activeView !== "settings" && !showOnboarding) {
    return activeExecutionRoot;
  }
  if (!commandTargetRoot) {
    return activeExecutionRoot;
  }
  return deriveCommandTargetExecutionRoot(commandTargetRoot, workspaces);
}

// Renders the main workspace body: Settings, first-launch Onboarding, or the Home/Thread stage with optional vertical terminal drawer.
export function ShellWorkspaceBody({
  activeView,
  initialProbing,
  onboardingEngaged,
  showOnboarding,
  showTerminalDrawer,
  activeExecutionRoot,
  providerCapabilitiesByInstance,
  stageContent,
}: ShellWorkspaceBodyProps) {
  const { t } = useTranslation();
  const { workspaces } = useWorkspacesQuery();
  const terminalDrawerOpen = useTerminalStore((state) => state.drawerOpen);
  const terminalDrawerSize = useTerminalStore((state) => state.drawerSize);
  const setTerminalDrawerOpen = useTerminalStore(
    (state) => state.setDrawerOpen,
  );
  const commandTargetRoot = useTerminalStore(
    (state) => state.commandTargetRoot,
  );
  const setCommandTargetRoot = useTerminalStore(
    (state) => state.setCommandTargetRoot,
  );
  const setTerminalDrawerSize = useTerminalStore(
    (state) => state.setDrawerSize,
  );
  const [isDraggingTerminalResize, setIsDraggingTerminalResize] =
    useState(false);
  const horizontalResizing = useLayoutStore(
    (state) => state.sidebarResizing || state.sidePaneResizing,
  );

  // Clears any Settings/Onboarding command target override as soon as the user returns to the Home workspace stage.
  useEffect(() => {
    if (
      activeView === "home" &&
      !showOnboarding &&
      commandTargetRoot !== null
    ) {
      setCommandTargetRoot(null);
    }
  }, [activeView, commandTargetRoot, setCommandTargetRoot, showOnboarding]);

  // Releases drag-resizing throttle state as soon as the pointer releases anywhere on the window.
  useEffect(() => {
    if (!isDraggingTerminalResize) return;
    return subscribePointerDragRelease(() =>
      setIsDraggingTerminalResize(false),
    );
  }, [isDraggingTerminalResize]);

  const showBottomTerminal =
    activeView === "settings" || showOnboarding
      ? terminalDrawerOpen
      : showTerminalDrawer;
  const [terminalMounted, setTerminalMounted] = useState(showBottomTerminal);
  // Keeps the terminal mounted once opened so xterm scrollback and viewport survive drawer toggles.
  useEffect(() => {
    if (showBottomTerminal) {
      setTerminalMounted(true);
    }
  }, [showBottomTerminal]);

  const terminalAnimated = useAnimatedResizablePanel({
    open: showBottomTerminal,
    expandedSize: `${terminalDrawerSize}%`,
    orientation: "vertical",
    animate: !isDraggingTerminalResize,
  });

  const drawerExecutionRoot = resolveShellTerminalExecutionRoot({
    activeView,
    showOnboarding,
    activeExecutionRoot,
    commandTargetRoot,
    workspaces,
  });
  const primaryContent =
    activeView === "settings" ? (
      <Suspense fallback={<ShellPaneFallback />}>
        <SettingsView
          providersSlot={
            <Suspense fallback={<ShellPaneFallback />}>
              <MarketplacePage />
            </Suspense>
          }
          onImportNativeSessions={() =>
            openNativeSessionImportDialog({ defaultScope: "all" })
          }
          extensionsMcpSlot={
            <Suspense fallback={<ShellPaneFallback />}>
              <ExternalMcpSection
                providerCapabilitiesByInstance={providerCapabilitiesByInstance}
              />
            </Suspense>
          }
          extensionsSkillsSlot={
            <Suspense fallback={<ShellPaneFallback />}>
              <SkillsSection />
            </Suspense>
          }
          extensionsRulesSlot={
            <Suspense fallback={<ShellPaneFallback />}>
              <RulesSection />
            </Suspense>
          }
          usageSlot={
            <Suspense fallback={<ShellPaneFallback />}>
              <UsageStatsSection />
            </Suspense>
          }
          onRestoreArchivedThread={restoreWorkspaceThread}
          onDeleteArchivedThread={async (thread, options) =>
            (await deleteWorkspaceThread(thread, { options })) !== null
          }
          onDeleteArchivedThreads={async (threadIds) =>
            (await deleteArchivedWorkspaceThreads(threadIds)) !== null
          }
        />
      </Suspense>
    ) : showOnboarding ? (
      <Suspense fallback={<ShellPaneFallback />}>
        <OnboardingView />
      </Suspense>
    ) : (
      stageContent
    );

  if (activeView !== "settings" && initialProbing && !onboardingEngaged) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-12 text-muted-foreground">
        <AppSpinner className="size-5" />
        <span className="text-sm">{t("onboarding.checking")}</span>
      </div>
    );
  }

  return (
    <ResizablePanelGroup
      orientation="vertical"
      defaultLayout={{
        "workspace-stage": showBottomTerminal ? 100 - terminalDrawerSize : 100,
        "workspace-terminal": showBottomTerminal ? terminalDrawerSize : 0,
      }}
      onLayoutChanged={(layout, meta) => {
        const next = layout["workspace-terminal"];
        if (!meta.isUserInteraction || typeof next !== "number") return;
        if (next <= 0) {
          setTerminalDrawerOpen(false);
        } else {
          setTerminalDrawerSize(next);
        }
      }}
      className="min-h-0 min-w-0 flex-1"
    >
      <ResizablePanel
        id="workspace-stage"
        defaultSize={
          showBottomTerminal ? `${100 - terminalDrawerSize}%` : "100%"
        }
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minStageHeight}
        className="flex min-h-0 min-w-0 flex-col"
      >
        {primaryContent}
      </ResizablePanel>

      {showBottomTerminal && (
        <ResizableHandle
          aria-label={t("terminal.resizeHandleLabel")}
          onPointerDown={() => setIsDraggingTerminalResize(true)}
          className={cn(
            RESIZABLE_HANDLE_BASE_CLASS,
            "h-1 w-full after:inset-x-3 after:top-1/2 after:h-0.5 after:-translate-y-1/2",
          )}
        />
      )}

      <ResizablePanel
        id="workspace-terminal"
        panelRef={terminalAnimated.panelRef}
        elementRef={terminalAnimated.elementRef}
        collapsible={!showBottomTerminal}
        disabled={!showBottomTerminal}
        collapsedSize={0}
        defaultSize={showBottomTerminal ? `${terminalDrawerSize}%` : "0%"}
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minTerminalHeight}
        maxSize={`${MAX_TERMINAL_DRAWER_SIZE}%`}
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-hidden",
          !showBottomTerminal && "pointer-events-none",
        )}
      >
        {terminalMounted && (
          <div
            aria-hidden={!showBottomTerminal}
            inert={!showBottomTerminal || undefined}
            className={cn(
              "flex h-[var(--pamu-pane-locked-height,100%)] min-h-0 w-full min-w-0 shrink-0 flex-col transition-opacity duration-200 ease-out motion-reduce:transition-none",
              showBottomTerminal ? "opacity-100" : "opacity-0",
            )}
          >
            <Suspense fallback={<ShellPaneFallback />}>
              <TerminalDrawer
                executionRoot={drawerExecutionRoot}
                isResizing={
                  isDraggingTerminalResize ||
                  horizontalResizing ||
                  !showBottomTerminal ||
                  terminalAnimated.isAnimating
                }
              />
            </Suspense>
          </div>
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

export interface ShellHorizontalCanvasProps {
  showRightSidePane: boolean;
  suppressSidePaneAnimation?: boolean;
  sidePaneReservedRightSlot?: "none" | "toggle" | "window-controls" | "both";
  activeExecutionRoot: ExecutionRootContext | null;
  activeThread?: Thread | null;
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
  gitStatusByPath: ReturnType<typeof useWorkspaceGitSync>["gitStatusByPath"];
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
  mainSheet: ReactNode;
}

// Renders the mounted right sibling side pane wired to lazy domain tab views.
function SidePaneCanvasContent({
  showRightSidePane,
  sidePaneReservedRightSlot,
  activeExecutionRoot,
  activeThread,
  providerCapabilitiesByInstance,
  gitStatusByPath,
  sidePaneMarkdownCtx,
  onOpenCodeComment,
}: {
  showRightSidePane: boolean;
  sidePaneReservedRightSlot: "none" | "toggle" | "window-controls" | "both";
  activeExecutionRoot: ExecutionRootContext | null;
  activeThread: Thread | null;
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
  gitStatusByPath: ReturnType<typeof useWorkspaceGitSync>["gitStatusByPath"];
  sidePaneMarkdownCtx: MarkdownWorkspaceContextValue | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}) {
  return (
    <div
      aria-hidden={!showRightSidePane}
      inert={!showRightSidePane || undefined}
      className="flex h-full min-h-0 w-full min-w-0 flex-1"
    >
      <Suspense fallback={<ShellPaneFallback />}>
        <DiffWorkerPoolProvider>
          <MarkdownWorkspaceContext.Provider value={sidePaneMarkdownCtx}>
            <WorkspaceSidePane
              executionRoot={activeExecutionRoot}
              showCloseButton={false}
              showWindowControls={false}
              reservedRightSlot={sidePaneReservedRightSlot}
              filesSlot={
                <Suspense fallback={<ShellPaneFallback />}>
                  <WorkspaceFilesPane
                    executionRoot={activeExecutionRoot}
                    gitStatusByPath={gitStatusByPath}
                  />
                </Suspense>
              }
              changesSlot={
                <Suspense fallback={<ShellPaneFallback />}>
                  <WorkspaceChangesPane executionRoot={activeExecutionRoot} />
                </Suspense>
              }
              renderSubagentTabIcon={(tab) => (
                <SubagentSidePaneTabIcon tab={tab} />
              )}
              renderSubagentDetailPane={(tab) => (
                <Suspense fallback={<ShellPaneFallback />}>
                  <SubagentDetailPane
                    key={tab.tabId}
                    tab={tab}
                    executionPath={activeExecutionRoot?.executionPath ?? null}
                    onOpenCodeComment={onOpenCodeComment}
                  />
                </Suspense>
              )}
              renderSubagentDirectoryPane={(threadId) => (
                <Suspense fallback={<ShellPaneFallback />}>
                  <SubagentDirectoryPane threadId={threadId} />
                </Suspense>
              )}
              renderSideChatPane={(tab) => (
                <Suspense fallback={<ShellPaneFallback />}>
                  <SideChatPane
                    key={tab.tabId}
                    tab={tab}
                    parentThread={activeThread}
                    providerCapabilitiesByInstance={
                      providerCapabilitiesByInstance
                    }
                  />
                </Suspense>
              )}
              renderBrowserPane={(tab) => (
                <Suspense fallback={<ShellPaneFallback />}>
                  <BrowserPreviewPane key={tab.tabId} tab={tab} />
                </Suspense>
              )}
            />
          </MarkdownWorkspaceContext.Provider>
        </DiffWorkerPoolProvider>
      </Suspense>
    </div>
  );
}

// Renders the floating main sheet optionally paired horizontally beside the sibling WorkspaceSidePane with 200ms smooth open/close.
export function ShellHorizontalCanvas({
  showRightSidePane,
  suppressSidePaneAnimation = false,
  sidePaneReservedRightSlot = "none",
  activeExecutionRoot,
  activeThread = null,
  providerCapabilitiesByInstance,
  gitStatusByPath,
  onOpenCodeComment,
  mainSheet,
}: ShellHorizontalCanvasProps) {
  const { t } = useTranslation();
  const sidePaneSize = useLayoutStore((state) => state.sidePaneSize);
  const setSidePaneSize = useLayoutStore((state) => state.setSidePaneSize);
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const setSidePaneResizing = useLayoutStore(
    (state) => state.setSidePaneResizing,
  );
  const pendingSideChatRequest = useSelectionQuoteStore(
    (state) => state.pendingSideChatRequest,
  );
  const [isDraggingSidePaneResize, setIsDraggingSidePaneResize] =
    useState(false);

  useBrowserTabsLifecycle({
    showRightSidePane,
    activeThreadId: activeThread?.id ?? null,
  });

  // Consumes pending "Ask in side chat" handoffs, reusing any open empty draft tab for the parent thread.
  useEffect(() => {
    if (!pendingSideChatRequest) return;
    useSelectionQuoteStore
      .getState()
      .consumePendingSideChatRequest(pendingSideChatRequest.seq);
    const defaultTitle = t("sideChat.defaultTabTitle");
    const tabTitle = formatSideChatTabTitle(
      pendingSideChatRequest.quote.text,
      defaultTitle,
    );
    const layoutState = useLayoutStore.getState();
    const existingDraft = layoutState.sideChatTabs.find(
      (tab) =>
        tab.parentThreadId === pendingSideChatRequest.parentThreadId &&
        tab.childThreadId === null,
    );
    let targetTabId: string;
    if (existingDraft) {
      targetTabId = existingDraft.tabId;
      layoutState.setSidePaneOpen(true);
      layoutState.setActiveSidePaneTabId(existingDraft.tabId);
      if (existingDraft.title === defaultTitle) {
        layoutState.updateSideChatTabTitle(existingDraft.tabId, tabTitle);
      }
    } else {
      targetTabId = layoutState.openSideChatTab({
        parentThreadId: pendingSideChatRequest.parentThreadId,
        childThreadId: null,
        title: tabTitle,
      });
    }
    const quoteResult = useSelectionQuoteStore
      .getState()
      .appendQuote(targetTabId, pendingSideChatRequest.quote);
    if (!quoteResult.ok) {
      notifySelectionQuoteLimit(quoteResult.reason, t);
    }
  }, [pendingSideChatRequest, t]);

  useEffect(() => {
    if (!isDraggingSidePaneResize) return;
    return subscribePointerDragRelease(() =>
      setIsDraggingSidePaneResize(false),
    );
  }, [isDraggingSidePaneResize]);

  const sidePaneAnimated = useAnimatedResizablePanel({
    open: showRightSidePane,
    expandedSize: `${sidePaneSize}%`,
    orientation: "horizontal",
    animate: !isDraggingSidePaneResize && !suppressSidePaneAnimation,
  });

  const sidePaneResizingActive =
    isDraggingSidePaneResize || sidePaneAnimated.isAnimating;
  useEffect(() => {
    setSidePaneResizing(sidePaneResizingActive);
    return () => setSidePaneResizing(false);
  }, [setSidePaneResizing, sidePaneResizingActive]);

  const sidePaneMarkdownCtx = useMemo<MarkdownWorkspaceContextValue | null>(
    () =>
      activeExecutionRoot
        ? {
            workspaceId: activeExecutionRoot.workspaceId,
            worktreePath: activeExecutionRoot.worktreePath,
            rootKey: activeExecutionRoot.rootKey,
            executionPath: activeExecutionRoot.executionPath,
            isGitRepo: activeExecutionRoot.isGitRepo,
          }
        : null,
    [activeExecutionRoot],
  );

  // Unmounts side-pane watchers/workers only after animated close settles (immediately when suppressed for Settings).
  const sidePaneMounted =
    showRightSidePane ||
    (!suppressSidePaneAnimation && sidePaneAnimated.isAnimating);

  return (
    <ResizablePanelGroup
      orientation="horizontal"
      defaultLayout={{
        "workspace-main": showRightSidePane ? 100 - sidePaneSize : 100,
        "workspace-side-pane": showRightSidePane ? sidePaneSize : 0,
      }}
      onLayoutChanged={(layout, meta) => {
        const next = layout["workspace-side-pane"];
        if (!meta.isUserInteraction || typeof next !== "number") return;
        if (next <= 0) {
          setSidePaneOpen(false);
        } else {
          setSidePaneSize(next);
        }
      }}
      className="min-h-0 min-w-0 flex-1"
    >
      <ResizablePanel
        id="workspace-main"
        defaultSize={showRightSidePane ? `${100 - sidePaneSize}%` : "100%"}
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minMainWidth}
        className="flex min-h-0 min-w-0"
      >
        {mainSheet}
      </ResizablePanel>

      {showRightSidePane && (
        <ResizableHandle
          aria-label={t("sidePane.resizeHandleLabel")}
          onPointerDown={() => setIsDraggingSidePaneResize(true)}
          className={cn(
            RESIZABLE_HANDLE_BASE_CLASS,
            "h-full w-1 after:inset-y-3 after:left-1/2 after:w-0.5 after:-translate-x-1/2",
          )}
        />
      )}

      <ResizablePanel
        id="workspace-side-pane"
        panelRef={sidePaneAnimated.panelRef}
        elementRef={sidePaneAnimated.elementRef}
        collapsible={!showRightSidePane}
        disabled={!showRightSidePane}
        collapsedSize={0}
        defaultSize={showRightSidePane ? `${sidePaneSize}%` : "0%"}
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minSidePaneWidth}
        maxSize="65%"
        className={cn(
          "flex min-h-0 min-w-0 overflow-hidden",
          !showRightSidePane && "pointer-events-none",
        )}
      >
        {sidePaneMounted && (
          <SidePaneCanvasContent
            showRightSidePane={showRightSidePane}
            sidePaneReservedRightSlot={sidePaneReservedRightSlot}
            activeExecutionRoot={activeExecutionRoot}
            activeThread={activeThread}
            providerCapabilitiesByInstance={providerCapabilitiesByInstance}
            gitStatusByPath={gitStatusByPath}
            sidePaneMarkdownCtx={sidePaneMarkdownCtx}
            onOpenCodeComment={onOpenCodeComment}
          />
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
