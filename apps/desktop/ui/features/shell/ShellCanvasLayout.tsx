/**
 * Main canvas layout panes for the desktop shell:
 * - `ShellWorkspaceBody`: routes between Settings, first-launch Onboarding, and the workspace stage + terminal drawer.
 * - `ShellHorizontalCanvas`: pairs the floating main sheet beside the sibling `WorkspaceSidePane`.
 */
import type { Workspace } from "@pamu/contracts";
import { cn } from "cn";
import { useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { DiffWorkerPoolProvider } from "@/components/code-view";
import { useAnimatedResizablePanel } from "@/components/motion";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Spinner } from "@/components/ui/spinner";
import {
  ExternalMcpSection,
  RulesAndSkillsSection,
} from "@/features/extensions";
import { OnboardingView } from "@/features/providers";
import { MarketplacePage } from "@/features/providers/marketplace";
import { openNativeSessionImportDialog } from "@/features/providers/session-import";
import { SettingsView } from "@/features/settings";
import {
  MAX_TERMINAL_DRAWER_SIZE,
  TerminalDrawer,
  useTerminalStore,
} from "@/features/terminal";
import { SubagentDetailPane, ThreadExportMenu } from "@/features/threads";
import { UsageStatsSection } from "@/features/usage";
import {
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  restoreWorkspaceThread,
} from "@/features/workspace";
import type { useWorkspaceGitSync } from "@/features/workspace/git";
import {
  WorkspaceChangesPane,
  WorkspaceFilesPane,
  WorkspaceSidePane,
} from "@/features/workspace/pane";
import {
  deriveCommandTargetExecutionRoot,
  type ExecutionRootContext,
} from "@/lib/executionRoot";
import {
  type ShellView,
  type TerminalExecutionRootRef,
  useLayoutStore,
  useWorkspacesQuery,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "@/state";

export interface ShellWorkspaceBodyProps {
  activeView: ShellView;
  initialProbing: boolean;
  onboardingEngaged: boolean;
  showOnboarding: boolean;
  showTerminalDrawer: boolean;
  activeExecutionRoot: ExecutionRootContext | null;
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
  const prefersReducedMotion = useReducedMotion();
  const [isDraggingTerminalResize, setIsDraggingTerminalResize] =
    useState(false);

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
    const handlePointerUp = () => setIsDraggingTerminalResize(false);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDraggingTerminalResize]);

  const showBottomTerminal =
    activeView === "settings" || showOnboarding
      ? terminalDrawerOpen
      : showTerminalDrawer;
  const [terminalMounted, setTerminalMounted] = useState(showBottomTerminal);
  // Mounts immediately when opening and unmounts once the 200ms close transition settles.
  useEffect(() => {
    if (showBottomTerminal) {
      setTerminalMounted(true);
      return;
    }
    if (prefersReducedMotion) {
      setTerminalMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setTerminalMounted(false), 220);
    return () => window.clearTimeout(timer);
  }, [prefersReducedMotion, showBottomTerminal]);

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
      <SettingsView
        providersSlot={
          <MarketplacePage
            onOpenNativeSessionImport={openNativeSessionImportDialog}
          />
        }
        extensionsMcpSlot={<ExternalMcpSection />}
        extensionsRulesSkillsSlot={<RulesAndSkillsSection />}
        usageSlot={<UsageStatsSection />}
        onRestoreArchivedThread={restoreWorkspaceThread}
        onDeleteArchivedThread={async (thread, options) =>
          (await deleteWorkspaceThread(thread, { options })) !== null
        }
        onDeleteArchivedThreads={async (threadIds) =>
          (await deleteArchivedWorkspaceThreads(threadIds)) !== null
        }
        renderArchivedThreadActions={(thread, { busy }) => (
          <ThreadExportMenu
            thread={thread}
            variant="icon"
            disabled={busy}
            testId="archive-row-export"
          />
        )}
      />
    ) : showOnboarding ? (
      <OnboardingView />
    ) : (
      stageContent
    );

  if (activeView !== "settings" && initialProbing && !onboardingEngaged) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-12 text-muted-foreground">
        <Spinner className="size-5" />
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

      <ResizableHandle
        aria-label={t("terminal.resizeHandleLabel")}
        disabled={!showBottomTerminal}
        onPointerDown={() => setIsDraggingTerminalResize(true)}
        className={cn(
          "group w-full bg-transparent hover:bg-transparent focus-visible:ring-1 focus-visible:ring-ring",
          showBottomTerminal
            ? "h-1.5 after:h-2"
            : "pointer-events-none h-0 overflow-hidden opacity-0 after:h-0",
        )}
      >
        <div className="h-0.5 w-8 rounded-full bg-transparent transition-colors group-hover:bg-border-hover group-data-[separator=active]:bg-ring" />
      </ResizableHandle>

      <ResizablePanel
        id="workspace-terminal"
        panelRef={terminalAnimated.panelRef}
        elementRef={terminalAnimated.elementRef}
        collapsible
        collapsedSize={0}
        defaultSize={showBottomTerminal ? `${terminalDrawerSize}%` : "0%"}
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minTerminalHeight}
        maxSize={`${MAX_TERMINAL_DRAWER_SIZE}%`}
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-hidden transition-opacity duration-200 ease-out motion-reduce:transition-none",
          showBottomTerminal ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        {terminalMounted && (
          <div
            aria-hidden={!showBottomTerminal}
            inert={!showBottomTerminal || undefined}
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <TerminalDrawer
              executionRoot={drawerExecutionRoot}
              isResizing={
                isDraggingTerminalResize ||
                !showBottomTerminal ||
                terminalAnimated.isAnimating
              }
            />
          </div>
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

export interface ShellHorizontalCanvasProps {
  showRightSidePane: boolean;
  activeExecutionRoot: ExecutionRootContext | null;
  gitStatusByPath: ReturnType<typeof useWorkspaceGitSync>["gitStatusByPath"];
  mainSheet: ReactNode;
}

// Renders the floating main sheet optionally paired horizontally beside the sibling WorkspaceSidePane with 200ms smooth open/close.
export function ShellHorizontalCanvas({
  showRightSidePane,
  activeExecutionRoot,
  gitStatusByPath,
  mainSheet,
}: ShellHorizontalCanvasProps) {
  const { t } = useTranslation();
  const sidePaneSize = useLayoutStore((state) => state.sidePaneSize);
  const setSidePaneSize = useLayoutStore((state) => state.setSidePaneSize);
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const prefersReducedMotion = useReducedMotion();
  const [isDraggingSidePaneResize, setIsDraggingSidePaneResize] =
    useState(false);
  const [sidePaneMounted, setSidePaneMounted] = useState(showRightSidePane);

  // Mounts immediately when opening and tears down watchers/workers once the 200ms close finishes.
  useEffect(() => {
    if (showRightSidePane) {
      setSidePaneMounted(true);
      return;
    }
    if (prefersReducedMotion) {
      setSidePaneMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setSidePaneMounted(false), 220);
    return () => window.clearTimeout(timer);
  }, [prefersReducedMotion, showRightSidePane]);

  useEffect(() => {
    if (!isDraggingSidePaneResize) return;
    const handlePointerUp = () => setIsDraggingSidePaneResize(false);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDraggingSidePaneResize]);

  const sidePaneAnimated = useAnimatedResizablePanel({
    open: showRightSidePane,
    expandedSize: `${sidePaneSize}%`,
    orientation: "horizontal",
    animate: !isDraggingSidePaneResize,
  });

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

      <ResizableHandle
        aria-label={t("sidePane.resizeHandleLabel")}
        disabled={!showRightSidePane}
        onPointerDown={() => setIsDraggingSidePaneResize(true)}
        className={cn(
          "group bg-transparent hover:bg-transparent focus-visible:ring-1 focus-visible:ring-ring",
          showRightSidePane
            ? "w-1.5 after:w-2"
            : "pointer-events-none w-0 overflow-hidden opacity-0 after:w-0",
        )}
      >
        <div className="h-7 w-0.5 rounded-full bg-transparent transition-colors group-hover:bg-border-hover group-data-[separator=active]:bg-ring" />
      </ResizableHandle>

      <ResizablePanel
        id="workspace-side-pane"
        panelRef={sidePaneAnimated.panelRef}
        elementRef={sidePaneAnimated.elementRef}
        collapsible
        collapsedSize={0}
        defaultSize={showRightSidePane ? `${sidePaneSize}%` : "0%"}
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minSidePaneWidth}
        maxSize="65%"
        className={cn(
          "flex min-h-0 min-w-0 overflow-hidden transition-opacity duration-200 ease-out motion-reduce:transition-none",
          showRightSidePane ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        {sidePaneMounted && (
          <div
            aria-hidden={!showRightSidePane}
            inert={!showRightSidePane || undefined}
            style={{ minWidth: "var(--pamu-pane-locked-width, 0px)" }}
            className="flex min-h-0 min-w-0 flex-1"
          >
            <DiffWorkerPoolProvider>
              <WorkspaceSidePane
                executionRoot={activeExecutionRoot}
                showWindowControls={showRightSidePane}
                filesSlot={
                  <WorkspaceFilesPane
                    executionRoot={activeExecutionRoot}
                    gitStatusByPath={gitStatusByPath}
                  />
                }
                changesSlot={
                  <WorkspaceChangesPane executionRoot={activeExecutionRoot} />
                }
                renderSubagentDetailPane={(tab) => (
                  <SubagentDetailPane key={tab.tabId} tab={tab} />
                )}
              />
            </DiffWorkerPoolProvider>
          </div>
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
