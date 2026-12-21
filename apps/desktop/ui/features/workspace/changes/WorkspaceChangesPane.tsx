/**
 * Complete Changes workbench view mounted in `WorkspaceSidePane`'s `changesSlot`.
 * Combines unstaged/staged source switching, batch & per-file staging, virtualized change list,
 * unified `<CodeView>` diff viewer, active write-lease protection, and graceful empty states.
 */

import type { GitChangeEntry } from "@pamu/contracts";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { fileTreeRevealStore } from "@/features/workspace/file-tree/fileTreeRevealStore";
import {
  gitWorkflowStore,
  useMutationWriteLeaseBlocked,
  useWorkspaceGitStore,
  useWriteLeaseBusy,
  workspaceGitStore,
} from "@/features/workspace/git";
import { useWideSplitPane } from "@/features/workspace/pane/useWideSplitPane";
import { useWorkspacePathActions } from "@/features/workspace/pane/useWorkspacePathActions";
import {
  getExecutionRootPullRequestSlice,
  pullRequestStore,
  usePullRequestStore,
} from "@/features/workspace/pull-requests";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { appToast, useLayoutStore } from "@/state";
import { GitChangeList } from "./GitChangeList";
import { GitDiffViewerPane } from "./GitDiffViewerPane";
import {
  ChangesCleanTreeState,
  ChangesEmptyScopeState,
  ChangesErrorState,
  ChangesLoadingState,
  ChangesNoWorkspaceState,
  ChangesUnavailableState,
} from "./WorkspaceChangesEmptyStates";
import { WorkspaceChangesToolbar } from "./WorkspaceChangesToolbar";

export interface WorkspaceChangesPaneProps {
  executionRoot: ExecutionRootContext | null;
}

// Mounts the local Git changes list and unified `<CodeView>` diff workbench inside the right sibling sheet.
export function WorkspaceChangesPane({
  executionRoot,
}: WorkspaceChangesPaneProps) {
  const { t } = useTranslation();
  const [discardPendingEntry, setDiscardPendingEntry] =
    useState<GitChangeEntry | null>(null);
  const [discardBusy, setDiscardBusy] = useState(false);

  const status = useWorkspaceGitStore((state) => state.status);
  const loading = useWorkspaceGitStore((state) => state.loading);
  const refreshing = useWorkspaceGitStore((state) => state.refreshing);
  const mutating = useWorkspaceGitStore((state) => state.mutating);
  const error = useWorkspaceGitStore((state) => state.error);
  const mutationError = useWorkspaceGitStore((state) => state.mutationError);
  const writeLeaseBusy = useWriteLeaseBusy();
  const mutationWriteLeaseBlocked = useMutationWriteLeaseBlocked();
  const activeSource = useWorkspaceGitStore((state) => state.activeSource);
  const selectedPath = useWorkspaceGitStore((state) => state.selectedPath);
  const diffStyle = useWorkspaceGitStore((state) => state.diffStyle);
  const wrapLines = useWorkspaceGitStore((state) => state.wrapLines);
  const diffLoading = useWorkspaceGitStore((state) => state.diffLoading);
  const diffError = useWorkspaceGitStore((state) => state.diffError);
  const activeDiff = useWorkspaceGitStore((state) => state.activeDiff);
  const prByRoot = usePullRequestStore((state) => state.byRoot);

  const prSlice = getExecutionRootPullRequestSlice(
    prByRoot,
    executionRoot?.rootKey ?? null,
  );
  const branchPullRequest =
    prSlice.branchName === (status?.summary.currentBranch ?? null)
      ? (prSlice.status?.pullRequest ?? null)
      : null;

  const { containerRef, isWideLayout } = useWideSplitPane();
  const pathActions = useWorkspacePathActions({
    executionRoot,
    onNotice: appToast.info,
    onError: appToast.error,
  });

  const unstagedEntries = status?.unstaged ?? [];
  const stagedEntries = status?.staged ?? [];
  const visibleEntries =
    activeSource === "staged" ? stagedEntries : unstagedEntries;

  const selectedEntry = useMemo<GitChangeEntry | null>(
    () => visibleEntries.find((entry) => entry.path === selectedPath) ?? null,
    [selectedPath, visibleEntries],
  );

  // Handles source toggle between unstaged and staged change lists.
  const handleSourceChange = useCallback((nextValues: string[]) => {
    const next = nextValues[0];
    if (next === "unstaged" || next === "staged") {
      void workspaceGitStore.getState().setActiveSource(next);
    }
  }, []);

  // Selects a change entry and lazily fetches its diff for the current scope.
  const handleSelectEntry = useCallback(
    (entry: GitChangeEntry) => {
      void workspaceGitStore.getState().selectChange(entry.path, activeSource);
    },
    [activeSource],
  );

  // Stages or unstages a single file while enforcing active write-lease protection.
  const handleToggleStageEntry = useCallback(
    (entry: GitChangeEntry) => {
      const store = workspaceGitStore.getState();
      if (activeSource === "staged") {
        void store.unstageFiles([entry.path]);
      } else {
        void store.stageFiles([entry.path]);
      }
    },
    [activeSource],
  );

  // Prompts for explicit confirmation before discarding unstaged modifications or deleting an untracked file.
  const handleDiscardEntry = useCallback((entry: GitChangeEntry) => {
    setDiscardPendingEntry(entry);
  }, []);

  // Executes irreversible working-tree discard only after explicit confirmation in the modal dialog.
  const handleConfirmDiscard = useCallback(async () => {
    const entry = discardPendingEntry;
    if (!entry || discardBusy) return;
    setDiscardBusy(true);
    try {
      const ok = await workspaceGitStore.getState().discardFiles([entry.path]);
      if (ok) {
        setDiscardPendingEntry(null);
        appToast.info(
          t("git.discardedFileNotice", {
            path: entry.workspaceRelativePath ?? entry.path,
          }),
        );
      }
    } finally {
      setDiscardBusy(false);
    }
  }, [discardBusy, discardPendingEntry, t]);

  // Fetches remote refs with `--prune` and surfaces a brief toast confirmation.
  const handleFetchRemote = useCallback(() => {
    void workspaceGitStore
      .getState()
      .fetchRemote()
      .then((ok) => {
        if (ok) appToast.info(t("git.fetchedRemoteNotice"));
      });
  }, [t]);

  // Fast-forward pulls (`--ff-only`) remote commits for the active branch.
  const handlePullRemote = useCallback(() => {
    void workspaceGitStore
      .getState()
      .pullRemote()
      .then((ok) => {
        if (ok) appToast.info(t("git.pulledRemoteNotice"));
      });
  }, [t]);

  // Pushes all current local changes onto the Git stash stack.
  const handleStashPush = useCallback(() => {
    void workspaceGitStore
      .getState()
      .stashPush({ includeUntracked: true })
      .then((ok) => {
        if (ok) appToast.info(t("git.stashedChangesNotice"));
      });
  }, [t]);

  // Pops the latest Git stash entry onto the working tree.
  const handleStashPop = useCallback(() => {
    void workspaceGitStore
      .getState()
      .stashPop()
      .then((ok) => {
        if (ok) appToast.info(t("git.poppedStashNotice"));
      });
  }, [t]);

  // Runs batch stage-all or unstage-all for the active source tab.
  const handleBatchStageAction = useCallback(() => {
    const store = workspaceGitStore.getState();
    if (activeSource === "staged") {
      void store.unstageAll();
    } else {
      void store.stageAll();
    }
  }, [activeSource]);

  // Refreshes local Git status, active diff, and current branch PR status manually.
  const handleManualRefresh = useCallback(() => {
    void workspaceGitStore
      .getState()
      .refreshStatus({ silent: false, invalidateDiffs: true });
    void pullRequestStore
      .getState()
      .refreshBranchStatus({ forceRefresh: true });
  }, []);

  // Jumps to the Files tab and expands/highlights the changed file inside `WorkspaceFilesPane`.
  const handleRevealInTree = useCallback(
    (entry: GitChangeEntry) => {
      if (!executionRoot || !entry.workspaceRelativePath) return;
      fileTreeRevealStore
        .getState()
        .requestReveal(executionRoot, entry.workspaceRelativePath);
      useLayoutStore.getState().openSidePaneTab("files");
    },
    [executionRoot],
  );

  // Opens the changed file in the OS default application via the host path boundary.
  const handleOpenExternal = useCallback(
    (entry: GitChangeEntry) =>
      pathActions.openPathExternal(entry.workspaceRelativePath),
    [pathActions],
  );

  // Reveals the changed file in the OS file manager via the host path boundary.
  const handleRevealInFileManager = useCallback(
    (entry: GitChangeEntry) =>
      pathActions.revealPathInFileManager(entry.workspaceRelativePath),
    [pathActions],
  );

  // Copies the execution-root-relative (or repo-relative fallback) POSIX path to clipboard.
  const handleCopyRelativePath = useCallback(
    (entry: GitChangeEntry) =>
      pathActions.copyRelativePath(entry.workspaceRelativePath ?? entry.path),
    [pathActions],
  );

  // Copies the native absolute path to clipboard using executionPath or repoRoot.
  const handleCopyAbsolutePath = useCallback(
    (entry: GitChangeEntry) => {
      if (!executionRoot) return;
      const baseRoot =
        entry.workspaceRelativePath !== null
          ? executionRoot.executionPath
          : (status?.summary.repoRoot ?? executionRoot.executionPath);
      pathActions.copyAbsolutePath(
        entry.workspaceRelativePath ?? entry.path,
        baseRoot,
      );
    },
    [executionRoot, pathActions, status?.summary.repoRoot],
  );

  // Retries loading the currently selected file's diff.
  const handleRetryDiff = useCallback(() => {
    if (!selectedPath) return;
    void workspaceGitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
  }, [selectedPath]);

  if (!executionRoot) return <ChangesNoWorkspaceState />;
  if (loading && !status) return <ChangesLoadingState />;
  if (error && !status) {
    return <ChangesErrorState error={error} onRetry={handleManualRefresh} />;
  }
  if (status && !status.summary.available) {
    return (
      <ChangesUnavailableState
        reason={status.summary.reason}
        workspaceName={executionRoot.workspaceName}
        onRefresh={handleManualRefresh}
      />
    );
  }

  const totalChangeCount = unstagedEntries.length + stagedEntries.length;
  const displayedMutationError = mutationError
    ? mutationWriteLeaseBlocked
      ? t("git.writeLeaseBlockedDescription")
      : mutationError
    : null;

  const listSection = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <WorkspaceChangesToolbar
        activeSource={activeSource}
        unstagedCount={unstagedEntries.length}
        stagedCount={stagedEntries.length}
        visibleCount={visibleEntries.length}
        totalChangeCount={totalChangeCount}
        aheadCount={status?.summary.aheadCount ?? 0}
        currentBranch={status?.summary.currentBranch ?? null}
        upstreamBranch={status?.summary.upstreamBranch ?? null}
        remotes={status?.summary.remotes ?? []}
        hasRemotes={(status?.summary.remotes.length ?? 0) > 0}
        detachedHead={Boolean(status?.summary.detachedHead)}
        branchPullRequest={branchPullRequest}
        writeLeaseBusy={writeLeaseBusy}
        mutating={mutating}
        refreshing={refreshing}
        displayedMutationError={displayedMutationError}
        onSourceChange={handleSourceChange}
        onBatchStageAction={handleBatchStageAction}
        onOpenCommitDialog={() =>
          gitWorkflowStore.getState().openCommitDialog()
        }
        onOpenPushDialog={() =>
          void gitWorkflowStore.getState().openPushDialog()
        }
        onOpenCreatePullRequest={() =>
          void pullRequestStore.getState().openCreatePullRequestDialog()
        }
        onFetchRemote={handleFetchRemote}
        onPullRemote={handlePullRemote}
        onStashPush={handleStashPush}
        onStashPop={handleStashPop}
        onManualRefresh={handleManualRefresh}
        onDismissMutationError={() =>
          workspaceGitStore.getState().dismissMutationError()
        }
      />

      {totalChangeCount === 0 ? (
        <ChangesCleanTreeState
          currentBranch={status?.summary.currentBranch ?? null}
        />
      ) : visibleEntries.length === 0 ? (
        <ChangesEmptyScopeState
          activeSource={activeSource}
          unstagedCount={unstagedEntries.length}
          stagedCount={stagedEntries.length}
          onSwitchSource={(next) =>
            void workspaceGitStore.getState().setActiveSource(next)
          }
        />
      ) : (
        <GitChangeList
          scope={activeSource}
          entries={visibleEntries}
          selectedPath={selectedPath}
          writeLeaseBusy={writeLeaseBusy}
          mutating={mutating}
          onSelectEntry={handleSelectEntry}
          onToggleStageEntry={handleToggleStageEntry}
          onDiscardEntry={handleDiscardEntry}
          onRevealInTree={handleRevealInTree}
          onRevealInFileManager={handleRevealInFileManager}
          onCopyRelativePath={handleCopyRelativePath}
          onCopyAbsolutePath={handleCopyAbsolutePath}
        />
      )}
    </div>
  );

  const diffSection = (
    <GitDiffViewerPane
      entry={selectedEntry}
      scope={activeSource}
      diff={activeDiff}
      loading={diffLoading}
      error={diffError}
      diffStyle={diffStyle}
      wrapLines={wrapLines}
      writeLeaseBusy={writeLeaseBusy}
      mutating={mutating}
      onDiffStyleChange={(next) =>
        workspaceGitStore.getState().setDiffStyle(next)
      }
      onToggleWrapLines={() => workspaceGitStore.getState().toggleWrapLines()}
      onToggleStageEntry={handleToggleStageEntry}
      onOpenExternal={handleOpenExternal}
      onRevealInFileManager={handleRevealInFileManager}
      onRetryDiff={handleRetryDiff}
      onCloseDiff={
        !isWideLayout && selectedEntry
          ? () => void workspaceGitStore.getState().selectChange(null)
          : undefined
      }
    />
  );

  return (
    <div
      ref={containerRef}
      data-testid="workspace-changes-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {isWideLayout && totalChangeCount > 0 ? (
        <ResizablePanelGroup
          key="changes-horizontal"
          orientation="horizontal"
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="changes-list"
            defaultSize="38%"
            minSize={200}
            maxSize="60%"
            className="flex min-h-0 min-w-0"
          >
            {listSection}
          </ResizablePanel>
          <ResizableHandle className="w-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
          <ResizablePanel
            id="changes-diff"
            defaultSize="62%"
            minSize={260}
            className="flex min-h-0 min-w-0"
          >
            {diffSection}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : !isWideLayout && selectedEntry ? (
        <ResizablePanelGroup
          key="changes-vertical"
          orientation="vertical"
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="changes-list-stack"
            defaultSize="40%"
            minSize={130}
            className="flex min-h-0 min-w-0"
          >
            {listSection}
          </ResizablePanel>
          <ResizableHandle className="h-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
          <ResizablePanel
            id="changes-diff-stack"
            defaultSize="60%"
            minSize={170}
            className="flex min-h-0 min-w-0"
          >
            {diffSection}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        listSection
      )}
      <ConfirmDialog
        open={discardPendingEntry !== null}
        onOpenChange={(open) => {
          if (!open && !discardBusy) setDiscardPendingEntry(null);
        }}
        tone="destructive"
        busy={discardBusy}
        locked={discardBusy}
        contentTestId="git-discard-confirm-dialog"
        title={t("git.discardConfirmTitle")}
        description={
          discardPendingEntry
            ? t("git.discardConfirmDescription", {
                path:
                  discardPendingEntry.workspaceRelativePath ??
                  discardPendingEntry.path,
              })
            : undefined
        }
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={discardBusy}
              onClick={() => setDiscardPendingEntry(null)}
            >
              {t("git.discardConfirmCancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="git-discard-confirm-button"
              disabled={discardBusy}
              onClick={() => void handleConfirmDiscard()}
            >
              {t("git.discardConfirmAction")}
            </Button>
          </>
        }
      />
    </div>
  );
}
