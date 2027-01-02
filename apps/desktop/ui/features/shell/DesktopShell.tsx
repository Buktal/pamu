/**
 * Unified desktop application composition root assembling sidebar, title bar,
 * floating workspace canvas, Thread/Home stage slots, Git/PR bindings, and global dialogs.
 */
import type { HostPlatform, Thread, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, MessageCirclePlus } from "lucide-react";
import { lazy, type RefObject, Suspense, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import { isDesktopHost } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  PanelRightCollapsedIcon,
  PanelRightExpandedIcon,
} from "@/components/icons";
import {
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { BrandBadge, WindowControls } from "@/components/shell-chrome";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import { useCompactSettingsRail } from "@/features/settings/useCompactSettingsRail";
import { ThreadExportMenu } from "@/features/threads/export";
import { useActiveBranchPullRequest } from "@/features/workspace/delivery/executionRootDelivery";
import { openWorkspaceFileTabInSidePane } from "@/features/workspace/file-preview";
import {
  ComposerGitChangesPill,
  GitBranchSwitcher,
  shouldShowComposerGitPill,
  useWorkspaceGitStore,
} from "@/features/workspace/git";
import { ThreadPullRequestsPanel } from "@/features/workspace/pull-requests";
import {
  relocateWorkspaceWithPicker,
  restoreWorkspaceThread,
} from "@/features/workspace/workspaceCommands";
import { rebuildMissingThreadWorktree } from "@/features/workspace/worktree-creation";
import type { SimpleTranslateFn } from "@/i18n";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import {
  buildExecutionRootKey,
  type ExecutionRootContext,
  truncatePathMiddle,
} from "@/lib/executionRoot";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  resolvePlatformShellChrome,
  type ThreadStageMode,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { HomeView } from "./home";
import { UncleanExitRecoveryBanner } from "./lifecycle/UncleanExitRecoveryBanner";
import { ShellHorizontalCanvas, ShellWorkspaceBody } from "./ShellCanvasLayout";
import { ShellDialogsHost } from "./ShellDialogsHost";
import { ResizableSidebarFrame } from "./ShellSidebarFrame";
import { Sidebar } from "./sidebar/Sidebar";
import {
  BrandSidebarToggleButton,
  type HeaderReservedLeftSlot,
  type HeaderReservedRightSlot,
  TitleBar,
  type TitleBarBreadcrumbItem,
  type TitleBarThreadChrome,
} from "./titlebar/TitleBar";
import { TitleBarHelpMenu } from "./titlebar/TitleBarHelpMenu";
import type { TitleBarThreadTitleMenuConfig } from "./titlebar/TitleBarThreadTitle";
import type { TitleBarTraceControlsConfig } from "./titlebar/TitleBarTraceControls";
import { useTitleBarThreadMenu } from "./titlebar/useTitleBarThreadMenu";
import { useTitleBarTraceControls } from "./titlebar/useTitleBarTraceControls";
import { useAppShellStage } from "./useAppShellStage";

const NEW_THREAD_SPEC = getShortcutSpec("new-thread");
const TOGGLE_SIDEBAR_SPEC = getShortcutSpec("toggle-sidebar");
const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");

const ThreadView = lazy(() =>
  import("@/features/threads/ThreadView").then((m) => ({
    default: m.ThreadView,
  })),
);
const ThreadTraceView = lazy(() =>
  import("@/features/threads/trace").then((m) => ({
    default: m.ThreadTraceView,
  })),
);
const SchedulesStage = lazy(() =>
  import("./schedules/SchedulesStage").then((m) => ({
    default: m.SchedulesStage,
  })),
);

// Lightweight spinner shown briefly while the lazy ThreadView chunk or archived projection loads.
function ThreadStageFallback() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <AppSpinner className="size-5" />
    </div>
  );
}

// Inline recovery surface shown when an active/archived thread snapshot fails to hydrate.
function ThreadStageError({ error }: { error: string | null }) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="thread-stage-error"
      className="flex min-h-0 flex-1 items-center justify-center px-6"
    >
      <div className="w-full max-w-md">
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          description={
            error ?? t("errors.codes.subscription_state_unavailable")
          }
          action={
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void threadProjectionStore
                    .getState()
                    .retryActiveSubscription()
                }
              >
                {t("common.retry")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => useNavigationStore.getState().startNewThread()}
              >
                {t("common.close")}
              </Button>
            </div>
          }
        />
      </div>
    </div>
  );
}

// Resolves trailing header clearance matching the pinned top-right chrome cluster.
function resolveHeaderRightSlot(
  canShowSidePane: boolean,
  hasWindowControls: boolean,
): HeaderReservedRightSlot {
  if (canShowSidePane && hasWindowControls) return "both";
  if (hasWindowControls) return "window-controls";
  if (canShowSidePane) return "toggle";
  return "none";
}

// Pinned non-sliding top-left brand badge / sidebar toggle aligned to exact ShellSidebarHeader coordinates.
function ShellTopLeftChrome({
  platform,
  isSettingsView,
  settingsCompact,
  showOnboarding,
  sidebarOpen,
  effectiveSidebarOpen,
  onToggleSidebar,
  onStartNewThread,
}: {
  platform: HostPlatform;
  isSettingsView: boolean;
  settingsCompact: boolean;
  showOnboarding: boolean;
  sidebarOpen: boolean;
  effectiveSidebarOpen: boolean;
  onToggleSidebar: () => void;
  onStartNewThread: () => void;
}) {
  const { t } = useTranslation();
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const isMac = platform === "macos";
  const isWindows = platform === "windows";
  const showStaticBadge = showOnboarding;
  const sidebarToggleExpanded = isSettingsView ? !settingsCompact : sidebarOpen;
  const sidebarShortcutLabel = formatShortcutLabel(
    TOGGLE_SIDEBAR_SPEC,
    platform,
    shortcutOverrides,
  );
  const newThreadShortcutLabel = formatShortcutLabel(
    NEW_THREAD_SPEC,
    platform,
    shortcutOverrides,
  );

  return (
    <div
      data-testid="shell-top-left-chrome"
      data-platform={platform}
      className={cn(
        "pointer-events-auto absolute z-30 flex h-12 items-center gap-0.5 select-none",
        isWindows ? "top-1.5" : "top-1",
        isMac ? "left-20" : "left-3",
        isSettingsView && settingsCompact && !isMac && "left-5",
      )}
    >
      {showStaticBadge ? (
        <span className="flex size-7 items-center justify-center">
          <BrandBadge variant="monochrome" />
        </span>
      ) : (
        <>
          <BrandSidebarToggleButton
            sidebarOpen={sidebarToggleExpanded}
            shortcutLabel={sidebarShortcutLabel}
            isMac={isMac}
            onToggle={onToggleSidebar}
          />
          {!isSettingsView && !effectiveSidebarOpen && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-md"
                    data-testid="collapsed-new-thread"
                    aria-label={t("sidebar.newThread")}
                    onClick={onStartNewThread}
                    className="text-foreground hover:bg-hover hover:text-foreground"
                  />
                }
              >
                <MessageCirclePlus />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <ShortcutTooltipContent
                  label={t("sidebar.newThread")}
                  shortcut={newThreadShortcutLabel}
                  isMac={isMac}
                />
              </AppTooltipContent>
            </Tooltip>
          )}
        </>
      )}
    </div>
  );
}

// Pinned non-sliding top-right side-pane toggle and Win/Linux window caption buttons.
function ShellTopRightChrome({
  platform,
  canShowSidePane,
  sidePaneOpen,
  onToggleSidePane,
}: {
  platform: HostPlatform;
  canShowSidePane: boolean;
  sidePaneOpen: boolean;
  onToggleSidePane: () => void;
}) {
  const { t } = useTranslation();
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const isWindows = platform === "windows";
  const sidePaneShortcutLabel = formatShortcutLabel(
    TOGGLE_SIDE_PANE_SPEC,
    platform,
    shortcutOverrides,
  );
  const toggleLabel = sidePaneOpen
    ? t("sidePane.close")
    : t("titlebar.toggleSidePane");

  return (
    <div
      data-testid="shell-top-right-chrome"
      data-platform={platform}
      className={cn(
        "pointer-events-auto absolute z-30 flex h-12 items-center gap-0.5 select-none",
        isWindows ? "top-1.5 right-3.5" : "top-1 right-3",
      )}
    >
      {canShowSidePane && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                data-testid={
                  sidePaneOpen ? "side-pane-close" : "titlebar-toggle-side-pane"
                }
                aria-label={toggleLabel}
                aria-pressed={sidePaneOpen}
                onClick={onToggleSidePane}
                className={cn(
                  "text-foreground hover:bg-hover hover:text-foreground",
                  sidePaneOpen && "bg-selected text-foreground",
                )}
              />
            }
          >
            {sidePaneOpen ? (
              <PanelRightExpandedIcon />
            ) : (
              <PanelRightCollapsedIcon />
            )}
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <ShortcutTooltipContent
              label={toggleLabel}
              shortcut={sidePaneShortcutLabel}
              isMac={platform === "macos"}
            />
          </AppTooltipContent>
        </Tooltip>
      )}
      <WindowControls />
    </div>
  );
}

// Builds title-bar thread chrome props when an active thread stage is visible.
function buildTitleBarThreadChrome(params: {
  stageThreadId: string | null;
  projectedActiveThread: Thread | null;
  activeThreadWorkspace: Workspace | null;
  activeExecutionRoot: ExecutionRootContext | null;
  isRecovering: boolean;
  stageMode: ThreadStageMode;
  onStageModeChange: (mode: ThreadStageMode) => void;
  threadSearchOpen: boolean;
  toggleThreadSearch: () => void;
  threadMenu: TitleBarThreadTitleMenuConfig | null;
  traceControls: TitleBarTraceControlsConfig | null;
  t: SimpleTranslateFn;
}): TitleBarThreadChrome | null {
  const {
    stageThreadId,
    projectedActiveThread,
    activeThreadWorkspace,
    activeExecutionRoot,
    isRecovering,
    stageMode,
    onStageModeChange,
    threadSearchOpen,
    toggleThreadSearch,
    threadMenu,
    traceControls,
    t,
  } = params;
  if (!stageThreadId || !projectedActiveThread) return null;

  const resolvedPath =
    activeExecutionRoot?.executionPath ?? projectedActiveThread.workspace;
  return {
    title: projectedActiveThread.title ?? t("thread.untitled"),
    workspaceId:
      activeExecutionRoot?.workspaceId ??
      projectedActiveThread.workspaceId ??
      null,
    workspaceName:
      activeThreadWorkspace?.name ?? truncatePathMiddle(resolvedPath, 24),
    workspacePath: resolvedPath,
    worktreePath:
      activeExecutionRoot?.worktreePath ??
      projectedActiveThread.worktreePath ??
      null,
    executionRootAvailable:
      activeExecutionRoot?.available ??
      projectedActiveThread.executionRootAvailable,
    isGitRepo:
      activeExecutionRoot?.isGitRepo ??
      activeThreadWorkspace?.isGitRepo ??
      false,
    gitBranch:
      activeExecutionRoot?.gitBranch ??
      projectedActiveThread.worktreeBranch ??
      null,
    gitBranchSlot: <GitBranchSwitcher variant="titlebar" embedded />,
    isArchived: projectedActiveThread.archivedAt !== null,
    isRecovering,
    stageMode,
    onStageModeChange,
    searchOpen: threadSearchOpen,
    onToggleSearch: toggleThreadSearch,
    threadMenu,
    traceControls,
  };
}

// Opens an inline code-review comment target in both layout tab state and the preview store.
function openCodeReviewComment(
  root: ExecutionRootContext | null,
  activeRootKey: string | null,
  comment: CodeReviewCommentTarget,
): void {
  if (!root || !activeRootKey) return;
  openWorkspaceFileTabInSidePane(root, comment.relativePath, {
    targetLine: comment.startLine,
    targetEndLine: comment.endLine,
    reviewComment: comment,
  });
}

// Routes between the schedules stage, active thread chat/trace view, and the Home draft composer.
function DesktopStageContent({
  stage,
  composerGitSlot,
  hasUncommittedChanges,
  traceSearchInputRef,
  onBreadcrumbChange,
  onRequestDeleteThread,
  onOpenCodeComment,
}: {
  stage: ReturnType<typeof useAppShellStage>;
  composerGitSlot: React.ReactNode;
  hasUncommittedChanges: boolean;
  traceSearchInputRef: RefObject<HTMLInputElement | null>;
  onBreadcrumbChange: (value: readonly TitleBarBreadcrumbItem[] | null) => void;
  onRequestDeleteThread: (thread: Thread) => void;
  onOpenCodeComment: (comment: CodeReviewCommentTarget) => void;
}) {
  if (stage.activeView === "schedules") {
    return (
      <Suspense fallback={<ThreadStageFallback />}>
        <SchedulesStage onBreadcrumbChange={onBreadcrumbChange} />
      </Suspense>
    );
  }
  if (!stage.activeThread) {
    if (stage.stageThreadId !== null) {
      if (stage.activeThreadProjection?.status === "error") {
        return <ThreadStageError error={stage.activeThreadProjection.error} />;
      }
      return <ThreadStageFallback />;
    }
    return <HomeView />;
  }
  return (
    <Suspense fallback={<ThreadStageFallback />}>
      {stage.threadStageMode === "trace" ? (
        <ThreadTraceView
          key={`trace:${stage.activeThread.id}`}
          thread={stage.projectedActiveThread ?? stage.activeThread}
          searchInputRef={traceSearchInputRef}
        />
      ) : (
        <ThreadView
          key={stage.activeThread.id}
          thread={stage.activeThread}
          workspace={stage.activeThreadWorkspace}
          providerCapabilitiesByInstance={stage.providerCapabilitiesByInstance}
          onRelocateWorkspace={relocateWorkspaceWithPicker}
          onRestoreThread={restoreWorkspaceThread}
          onRequestDeleteThread={onRequestDeleteThread}
          composerGitSlot={composerGitSlot}
          threadPullRequestsSlot={
            <ThreadPullRequestsPanel threadId={stage.activeThread.id} />
          }
          onRebuildWorktree={rebuildMissingThreadWorktree}
          hasUncommittedChanges={hasUncommittedChanges}
          onOpenCodeComment={onOpenCodeComment}
          archivedBannerExtraActions={
            <ThreadExportMenu
              thread={stage.projectedActiveThread ?? stage.activeThread}
              buttonVariant="outline"
              testId="archived-banner-export"
            />
          }
        />
      )}
    </Suspense>
  );
}

// Composes the full-height sidebar, floating workspace canvas, thread/home stage, and global dialogs.
export function DesktopShell() {
  const { t } = useTranslation();
  const [pendingBannerDelete, setPendingBannerDelete] = useState<Thread | null>(
    null,
  );
  const [schedulesBreadcrumb, setSchedulesBreadcrumb] = useState<
    readonly TitleBarBreadcrumbItem[] | null
  >(null);
  const traceSearchInputRef = useRef<HTMLInputElement | null>(null);
  const stage = useAppShellStage();
  const { traceControls, traceNativeSession } = useTitleBarTraceControls({
    stageMode: stage.threadStageMode,
    searchInputRef: traceSearchInputRef,
  });
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const gitRootKey = useWorkspaceGitStore((state) => state.rootKey);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const isConversationFullView = useLayoutStore(
    (state) =>
      state.sidePaneOpen &&
      state.sidePaneFullView &&
      state.fullViewSurface === "conversation",
  );
  const toggleSidebarForView = useLayoutStore(
    (state) => state.toggleSidebarForView,
  );
  const toggleSidePane = useLayoutStore((state) => state.toggleSidePane);
  const settingsCompact = useCompactSettingsRail();
  const startNewThread = useNavigationStore((state) => state.startNewThread);
  const activeBranchPullRequest = useActiveBranchPullRequest();
  const activeRootKey = stage.activeExecutionRoot
    ? buildExecutionRootKey(
        stage.activeExecutionRoot.workspaceId,
        stage.activeExecutionRoot.worktreePath,
      )
    : null;
  const handleOpenCodeComment = (comment: CodeReviewCommentTarget) =>
    openCodeReviewComment(stage.activeExecutionRoot, activeRootKey, comment);
  const hasUncommittedChanges =
    activeRootKey !== null &&
    gitRootKey === activeRootKey &&
    Boolean(gitStatus?.summary.available && gitStatus.summary.dirty);
  const composerGitSlot =
    activeRootKey !== null &&
    gitRootKey === activeRootKey &&
    shouldShowComposerGitPill(gitStatus, activeBranchPullRequest) ? (
      <ComposerGitChangesPill />
    ) : null;

  const titleBarThreadMenu = useTitleBarThreadMenu({
    thread: stage.stageThreadId ? stage.projectedActiveThread : null,
    snapshot: stage.activeThreadProjection?.snapshot ?? null,
    workspace: stage.activeThreadWorkspace,
    workspaceAvailable:
      stage.activeExecutionRoot?.available ??
      stage.projectedActiveThread?.executionRootAvailable ??
      true,
    isGitRepo:
      stage.activeExecutionRoot?.isGitRepo ??
      stage.activeThreadWorkspace?.isGitRepo ??
      false,
    stageMode: stage.threadStageMode,
    traceNativeSession,
    onRequestDelete: setPendingBannerDelete,
  });

  const titleBarThreadChrome = buildTitleBarThreadChrome({
    stageThreadId: stage.stageThreadId,
    projectedActiveThread: stage.projectedActiveThread,
    activeThreadWorkspace: stage.activeThreadWorkspace,
    activeExecutionRoot: stage.activeExecutionRoot,
    isRecovering: stage.activeThreadProjection?.status === "recovering",
    stageMode: stage.threadStageMode,
    onStageModeChange: stage.setThreadStageMode,
    threadSearchOpen: stage.threadSearchOpen,
    toggleThreadSearch: stage.toggleThreadSearch,
    threadMenu: titleBarThreadMenu,
    traceControls,
    t,
  });

  const workspaceStageContent = (
    <DesktopStageContent
      stage={stage}
      composerGitSlot={composerGitSlot}
      hasUncommittedChanges={hasUncommittedChanges}
      traceSearchInputRef={traceSearchInputRef}
      onBreadcrumbChange={setSchedulesBreadcrumb}
      onRequestDeleteThread={setPendingBannerDelete}
      onOpenCodeComment={handleOpenCodeComment}
    />
  );

  const shellChrome = resolvePlatformShellChrome(stage.platform);
  const isSettingsView = stage.activeView === "settings";
  const effectiveSidebarOpen = isSettingsView
    ? true
    : stage.showOnboarding
      ? false
      : stage.sidebarOpen;
  const hasWindowControls = isDesktopHost() && stage.platform !== "macos";
  const reservedRightSlot = resolveHeaderRightSlot(
    stage.canShowSidePane,
    hasWindowControls,
  );
  const reservedLeftSlot: HeaderReservedLeftSlot =
    !effectiveSidebarOpen && !isSettingsView
      ? stage.showOnboarding
        ? "toggle"
        : "toggle-and-new"
      : "none";

  const mainWorkspaceSheet = (
    <main
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-[0.5px] border-border bg-background text-foreground",
        shellChrome.sheetRadiusClass,
      )}
    >
      <TitleBar
        threadChrome={titleBarThreadChrome}
        breadcrumb={
          stage.activeView === "schedules" ? schedulesBreadcrumb : null
        }
        showSidePaneToggle={false}
        showTerminalToggle={stage.canShowSidePane}
        terminalOpen={stage.showTerminalDrawer}
        onToggleTerminal={stage.handleToggleTerminal}
        hideWindowControls
        hideCollapsedBrandControls
        reservedLeftSlot={reservedLeftSlot}
        reservedRightSlot={
          stage.showRightSidePane && !isConversationFullView
            ? "none"
            : reservedRightSlot
        }
      />
      <UncleanExitRecoveryBanner />
      <ShellWorkspaceBody
        activeView={stage.activeView}
        initialProbing={stage.initialProbing}
        onboardingEngaged={stage.onboardingEngaged}
        showOnboarding={stage.showOnboarding}
        showTerminalDrawer={stage.showTerminalDrawer}
        activeExecutionRoot={stage.activeExecutionRoot}
        providerCapabilitiesByInstance={stage.providerCapabilitiesByInstance}
        stageContent={workspaceStageContent}
      />
    </main>
  );

  return (
    <div className="relative flex h-dvh w-screen overflow-hidden overscroll-none bg-sidebar text-foreground">
      <ShellTopLeftChrome
        platform={stage.platform}
        isSettingsView={isSettingsView}
        settingsCompact={settingsCompact}
        showOnboarding={stage.showOnboarding}
        sidebarOpen={stage.sidebarOpen}
        effectiveSidebarOpen={effectiveSidebarOpen}
        onToggleSidebar={() => toggleSidebarForView(stage.activeView)}
        onStartNewThread={() => startNewThread()}
      />

      <ShellTopRightChrome
        platform={stage.platform}
        canShowSidePane={stage.canShowSidePane}
        sidePaneOpen={sidePaneOpen}
        onToggleSidePane={toggleSidePane}
      />

      <ResizableSidebarFrame
        open={effectiveSidebarOpen}
        resizable={!isSettingsView}
        compact={isSettingsView && settingsCompact}
        platform={stage.platform}
      >
        {isSettingsView ? (
          <SettingsSidebar
            hideBrandBadge
            compact={settingsCompact}
            footerLeadingSlot={
              <TitleBarHelpMenu
                side="top"
                triggerSize="icon-lg"
                triggerClassName="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                testId="sidebar-help-menu-trigger"
              />
            }
          />
        ) : (
          <Sidebar showHeaderToggle={false} />
        )}
      </ResizableSidebarFrame>

      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1",
          shellChrome.outerPaddingClass,
          effectiveSidebarOpen && "pl-0",
        )}
      >
        <ShellHorizontalCanvas
          showRightSidePane={stage.showRightSidePane}
          suppressSidePaneAnimation={stage.activeView !== "home"}
          sidePaneReservedLeftSlot={reservedLeftSlot}
          sidePaneReservedRightSlot={reservedRightSlot}
          activeExecutionRoot={stage.activeExecutionRoot}
          activeThread={stage.projectedActiveThread ?? stage.activeThread}
          providerCapabilitiesByInstance={stage.providerCapabilitiesByInstance}
          gitStatusByPath={stage.gitStatusByPath}
          onOpenCodeComment={handleOpenCodeComment}
          mainSheet={mainWorkspaceSheet}
        />
      </div>

      <ShellDialogsHost
        pendingBannerDelete={pendingBannerDelete}
        onCloseBannerDelete={() => setPendingBannerDelete(null)}
      />
    </div>
  );
}
