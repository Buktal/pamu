/**
 * Desktop app root shell implementing the framed floating-canvas layout.
 * Pure layout and view-mounting shell; startup hydration, host subscriptions, shortcut dispatch,
 * theme/language watching, stage state derivation, notice banners, canvas split panes, and global
 * dialogs live in `state/` and `features/shell/`.
 */
import "./App.css";
import type { Thread, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AppToaster } from "@/components/AppToaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerExtensionsButton } from "@/features/extensions";
import { SettingsSidebar } from "@/features/settings";
import {
  HomeView,
  ShellDialogsHost,
  ShellHorizontalCanvas,
  ShellWorkspaceBody,
  Sidebar,
  TitleBar,
  type TitleBarThreadChrome,
  useAppShellStage,
} from "@/features/shell";
import { ThreadExportMenu, ThreadView } from "@/features/threads";
import {
  relocateWorkspaceWithPicker,
  restoreWorkspaceThread,
} from "@/features/workspace";
import {
  ComposerGitChangesPill,
  GitBranchSwitcher,
  shouldShowComposerGitPill,
  useGitWorkflowStore,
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

// Builds title-bar thread chrome props when an active thread stage is visible.
function buildTitleBarThreadChrome(params: {
  subscribedThreadId: string | null;
  projectedActiveThread: Thread | null;
  activeThreadWorkspace: Workspace | null;
  activeExecutionRoot: ExecutionRootContext | null;
  isRecovering: boolean;
  threadSearchOpen: boolean;
  toggleThreadSearch: () => void;
  t: SimpleTranslateFn;
}): TitleBarThreadChrome | null {
  const {
    subscribedThreadId,
    projectedActiveThread,
    activeThreadWorkspace,
    activeExecutionRoot,
    isRecovering,
    threadSearchOpen,
    toggleThreadSearch,
    t,
  } = params;
  if (!subscribedThreadId || !projectedActiveThread) return null;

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

// Root desktop shell mounting the full-height sidebar, floating workspace canvas, and orthogonal panes.
function App() {
  const { t } = useTranslation();
  const [pendingBannerDelete, setPendingBannerDelete] = useState<Thread | null>(
    null,
  );
  const stage = useAppShellStage();
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const gitRootKey = useWorkspaceGitStore((state) => state.rootKey);
  const activeBranchPullRequest = useGitWorkflowStore(
    (state) => state.activeBranchPullRequest,
  );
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
    subscribedThreadId: stage.subscribedThreadId,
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

  const mainWorkspaceSheet = (
    <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border-subtle bg-background text-foreground">
      <TitleBar
        threadChrome={titleBarThreadChrome}
        showSidePaneToggle={stage.canShowSidePane}
        showTerminalToggle={stage.canShowSidePane}
        terminalOpen={stage.showTerminalDrawer}
        onToggleTerminal={stage.handleToggleTerminal}
        hideWindowControls={stage.showRightSidePane}
      />
      <ShellWorkspaceBody
        activeView={stage.activeView}
        initialProbing={stage.initialProbing}
        onboardingEngaged={stage.onboardingEngaged}
        showOnboarding={stage.showOnboarding}
        showTerminalDrawer={stage.showTerminalDrawer}
        activeExecutionRoot={stage.activeExecutionRoot}
        stageContent={workspaceStageContent}
      />
    </main>
  );

  return (
    <AppToaster>
      <TooltipProvider delay={300}>
        <div className="flex h-screen w-screen overflow-hidden bg-sidebar text-foreground">
          {stage.sidebarOpen &&
            (stage.activeView === "settings" ? (
              <SettingsSidebar />
            ) : (
              <Sidebar />
            ))}

          <div
            className={cn(
              "flex min-h-0 min-w-0 flex-1 p-1.5",
              stage.sidebarOpen && "pl-0",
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
      </TooltipProvider>
    </AppToaster>
  );
}

export default App;
