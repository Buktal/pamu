/**
 * Unified desktop application composition root assembling sidebar, title bar,
 * floating workspace canvas, Thread/Home stage slots, Git/PR/extensions bindings, and global dialogs.
 */
import type { Thread, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ComposerExtensionsButton } from "@/features/extensions";
import { SettingsSidebar } from "@/features/settings";
import { ThreadExportMenu, ThreadView } from "@/features/threads";
import {
  relocateWorkspaceWithPicker,
  restoreWorkspaceThread,
} from "@/features/workspace";
import { useActiveBranchPullRequest } from "@/features/workspace/delivery";
import {
  ComposerGitChangesPill,
  GitBranchSwitcher,
  shouldShowComposerGitPill,
  useWorkspaceGitStore,
  useWriteLeaseBusy,
} from "@/features/workspace/git";
import { ThreadPullRequestsPanel } from "@/features/workspace/pull-requests";
import {
  MissingWorktreeBanner,
  rebuildMissingThreadWorktree,
} from "@/features/workspace/worktree-creation";
import type { SimpleTranslateFn } from "@/i18n";
import {
  buildExecutionRootKey,
  type ExecutionRootContext,
  truncatePathMiddle,
} from "@/lib/executionRoot";
import { resolvePlatformShellChrome } from "@/state";
import { HomeView } from "./home";
import { UncleanExitRecoveryBanner } from "./lifecycle";
import { ShellHorizontalCanvas, ShellWorkspaceBody } from "./ShellCanvasLayout";
import { ShellDialogsHost } from "./ShellDialogsHost";
import { ResizableSidebarFrame } from "./ShellSidebarFrame";
import { Sidebar } from "./sidebar";
import { TitleBar, type TitleBarThreadChrome } from "./titlebar";
import { useAppShellStage } from "./useAppShellStage";

// Builds title-bar thread chrome props when an active thread stage is visible.
function buildTitleBarThreadChrome(params: {
  stageThreadId: string | null;
  projectedActiveThread: Thread | null;
  activeThreadWorkspace: Workspace | null;
  activeExecutionRoot: ExecutionRootContext | null;
  isRecovering: boolean;
  threadSearchOpen: boolean;
  toggleThreadSearch: () => void;
  t: SimpleTranslateFn;
}): TitleBarThreadChrome | null {
  const {
    stageThreadId,
    projectedActiveThread,
    activeThreadWorkspace,
    activeExecutionRoot,
    isRecovering,
    threadSearchOpen,
    toggleThreadSearch,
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
    gitBranchSlot: <GitBranchSwitcher variant="titlebar" />,
    isArchived: projectedActiveThread.archivedAt !== null,
    isRecovering,
    searchOpen: threadSearchOpen,
    onToggleSearch: toggleThreadSearch,
    extraActions: (
      <ThreadExportMenu
        thread={projectedActiveThread}
        variant="icon"
        testId="titlebar-thread-export"
      />
    ),
  };
}

// Composes the full-height sidebar, floating workspace canvas, thread/home stage, and global dialogs.
export function DesktopShell() {
  const { t } = useTranslation();
  const [pendingBannerDelete, setPendingBannerDelete] = useState<Thread | null>(
    null,
  );
  const stage = useAppShellStage();
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const gitRootKey = useWorkspaceGitStore((state) => state.rootKey);
  const activeBranchPullRequest = useActiveBranchPullRequest();
  const writeLeaseBusy = useWriteLeaseBusy();
  const activeRootKey = stage.activeExecutionRoot
    ? buildExecutionRootKey(
        stage.activeExecutionRoot.workspaceId,
        stage.activeExecutionRoot.worktreePath,
      )
    : null;
  const composerGitSlot =
    activeRootKey !== null &&
    gitRootKey === activeRootKey &&
    shouldShowComposerGitPill(gitStatus, activeBranchPullRequest) ? (
      <ComposerGitChangesPill />
    ) : null;

  const titleBarThreadChrome = buildTitleBarThreadChrome({
    stageThreadId: stage.stageThreadId,
    projectedActiveThread: stage.projectedActiveThread,
    activeThreadWorkspace: stage.activeThreadWorkspace,
    activeExecutionRoot: stage.activeExecutionRoot,
    isRecovering: stage.activeThreadProjection?.status === "recovering",
    threadSearchOpen: stage.threadSearchOpen,
    toggleThreadSearch: stage.toggleThreadSearch,
    t,
  });

  const workspaceStageContent = stage.activeThread ? (
    <ThreadView
      key={stage.activeThread.id}
      thread={stage.activeThread}
      workspace={stage.activeThreadWorkspace}
      providerCapabilitiesByInstance={stage.providerCapabilitiesByInstance}
      onRelocateWorkspace={relocateWorkspaceWithPicker}
      onRestoreThread={restoreWorkspaceThread}
      onRequestDeleteThread={setPendingBannerDelete}
      writeLeaseBusy={writeLeaseBusy}
      composerGitSlot={composerGitSlot}
      threadPullRequestsSlot={
        <ThreadPullRequestsPanel threadId={stage.activeThread.id} />
      }
      renderComposerExtensions={(params) => (
        <ComposerExtensionsButton {...params} />
      )}
      onRebuildWorktree={rebuildMissingThreadWorktree}
      renderMissingWorktreeBanner={(params) => (
        <MissingWorktreeBanner {...params} />
      )}
      archivedBannerExtraActions={
        <ThreadExportMenu
          thread={stage.projectedActiveThread ?? stage.activeThread}
          buttonVariant="outline"
          testId="archived-banner-export"
        />
      }
    />
  ) : (
    <HomeView />
  );

  const shellChrome = resolvePlatformShellChrome(stage.platform);
  const effectiveSidebarOpen =
    stage.activeView === "settings" ? true : stage.sidebarOpen;

  const mainWorkspaceSheet = (
    <main
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-[0.5px] border-border bg-background text-foreground shadow-xs",
        shellChrome.sheetRadiusClass,
      )}
    >
      <TitleBar
        threadChrome={titleBarThreadChrome}
        showSidePaneToggle={stage.canShowSidePane && !stage.showRightSidePane}
        showTerminalToggle={stage.canShowSidePane}
        terminalOpen={stage.showTerminalDrawer}
        onToggleTerminal={stage.handleToggleTerminal}
        hideWindowControls={stage.showRightSidePane}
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
    <div className="flex h-dvh w-screen overflow-hidden bg-sidebar text-foreground">
      <ResizableSidebarFrame
        open={effectiveSidebarOpen}
        resizable={stage.activeView !== "settings"}
        platform={stage.platform}
      >
        {stage.activeView === "settings" ? <SettingsSidebar /> : <Sidebar />}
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
          activeExecutionRoot={stage.activeExecutionRoot}
          gitStatusByPath={stage.gitStatusByPath}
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
