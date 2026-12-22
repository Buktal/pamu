/**
 * Stateful view-model hooks supporting `WorkspaceChangesPane`.
 * Coordinates Git store subscriptions, discard confirmation state, remote/stash actions,
 * and execution-root path actions while keeping `WorkspaceChangesPane.tsx` focused on layout.
 */
import type { GitChangeEntry, GitDiffScope } from "@pamu/contracts";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { fileTreeRevealStore } from "@/features/workspace/file-tree/fileTreeRevealStore";
import {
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

// Reads workspace Git, write-lease, and branch PR selectors for the active execution root.
function useChangesStoreState(executionRoot: ExecutionRootContext | null) {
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

  const unstagedEntries = status?.unstaged ?? [];
  const stagedEntries = status?.staged ?? [];
  const visibleEntries =
    activeSource === "staged" ? stagedEntries : unstagedEntries;
  const selectedEntry = useMemo<GitChangeEntry | null>(
    () => visibleEntries.find((entry) => entry.path === selectedPath) ?? null,
    [selectedPath, visibleEntries],
  );

  return {
    status,
    loading,
    refreshing,
    mutating,
    error,
    mutationError,
    writeLeaseBusy,
    mutationWriteLeaseBlocked,
    activeSource,
    selectedPath,
    diffStyle,
    wrapLines,
    diffLoading,
    diffError,
    activeDiff,
    branchPullRequest,
    unstagedEntries,
    stagedEntries,
    visibleEntries,
    selectedEntry,
  };
}

// Manages modal confirmation and irreversible execution for discarding a single working-tree change.
function useDiscardConfirmation() {
  const { t } = useTranslation();
  const [discardPendingEntry, setDiscardPendingEntry] =
    useState<GitChangeEntry | null>(null);
  const [discardBusy, setDiscardBusy] = useState(false);

  const handleDiscardEntry = useCallback((entry: GitChangeEntry) => {
    setDiscardPendingEntry(entry);
  }, []);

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

  return {
    discardPendingEntry,
    setDiscardPendingEntry,
    discardBusy,
    handleDiscardEntry,
    handleConfirmDiscard,
  };
}

// Binds staging, remote sync, stash, and manual refresh actions for `WorkspaceChangesPane`.
function useChangesGitActions(
  activeSource: GitDiffScope,
  selectedPath: string | null,
) {
  const { t } = useTranslation();

  const handleSourceChange = useCallback((nextValues: string[]) => {
    const next = nextValues[0];
    if (next === "unstaged" || next === "staged") {
      void workspaceGitStore.getState().setActiveSource(next);
    }
  }, []);

  const handleSelectEntry = useCallback(
    (entry: GitChangeEntry) => {
      void workspaceGitStore.getState().selectChange(entry.path, activeSource);
    },
    [activeSource],
  );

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

  const handleFetchRemote = useCallback(() => {
    void workspaceGitStore
      .getState()
      .fetchRemote()
      .then((ok) => {
        if (ok) appToast.info(t("git.fetchedRemoteNotice"));
      });
  }, [t]);

  const handlePullRemote = useCallback(() => {
    void workspaceGitStore
      .getState()
      .pullRemote()
      .then((ok) => {
        if (ok) appToast.info(t("git.pulledRemoteNotice"));
      });
  }, [t]);

  const handleStashPush = useCallback(() => {
    void workspaceGitStore
      .getState()
      .stashPush({ includeUntracked: true })
      .then((ok) => {
        if (ok) appToast.info(t("git.stashedChangesNotice"));
      });
  }, [t]);

  const handleStashPop = useCallback(() => {
    void workspaceGitStore
      .getState()
      .stashPop()
      .then((ok) => {
        if (ok) appToast.info(t("git.poppedStashNotice"));
      });
  }, [t]);

  const handleBatchStageAction = useCallback(() => {
    const store = workspaceGitStore.getState();
    if (activeSource === "staged") {
      void store.unstageAll();
    } else {
      void store.stageAll();
    }
  }, [activeSource]);

  const handleManualRefresh = useCallback(() => {
    void workspaceGitStore
      .getState()
      .refreshStatus({ silent: false, invalidateDiffs: true });
    void pullRequestStore
      .getState()
      .refreshBranchStatus({ forceRefresh: true });
  }, []);

  const handleRetryDiff = useCallback(() => {
    if (!selectedPath) return;
    void workspaceGitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
  }, [selectedPath]);

  return {
    handleSourceChange,
    handleSelectEntry,
    handleToggleStageEntry,
    handleFetchRemote,
    handlePullRemote,
    handleStashPush,
    handleStashPop,
    handleBatchStageAction,
    handleManualRefresh,
    handleRetryDiff,
  };
}

// Binds file-tree reveal, OS open/reveal, and clipboard path copy callbacks for change entries.
function useChangesPathHandlers(
  executionRoot: ExecutionRootContext | null,
  repoRoot: string | null | undefined,
) {
  const pathActions = useWorkspacePathActions({
    executionRoot,
    onNotice: appToast.info,
    onError: appToast.error,
  });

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

  const handleOpenExternal = useCallback(
    (entry: GitChangeEntry) =>
      pathActions.openPathExternal(entry.workspaceRelativePath),
    [pathActions],
  );

  const handleRevealInFileManager = useCallback(
    (entry: GitChangeEntry) =>
      pathActions.revealPathInFileManager(entry.workspaceRelativePath),
    [pathActions],
  );

  const handleCopyRelativePath = useCallback(
    (entry: GitChangeEntry) =>
      pathActions.copyRelativePath(entry.workspaceRelativePath ?? entry.path),
    [pathActions],
  );

  const handleCopyAbsolutePath = useCallback(
    (entry: GitChangeEntry) => {
      if (!executionRoot) return;
      const baseRoot =
        entry.workspaceRelativePath !== null
          ? executionRoot.executionPath
          : (repoRoot ?? executionRoot.executionPath);
      pathActions.copyAbsolutePath(
        entry.workspaceRelativePath ?? entry.path,
        baseRoot,
      );
    },
    [executionRoot, pathActions, repoRoot],
  );

  return {
    handleRevealInTree,
    handleOpenExternal,
    handleRevealInFileManager,
    handleCopyRelativePath,
    handleCopyAbsolutePath,
  };
}

// Composes all reactive state, layout measurements, and action handlers for `WorkspaceChangesPane`.
export function useWorkspaceChangesPane(
  executionRoot: ExecutionRootContext | null,
) {
  const storeState = useChangesStoreState(executionRoot);
  const { containerRef, isWideLayout } = useWideSplitPane();
  const discard = useDiscardConfirmation();
  const gitActions = useChangesGitActions(
    storeState.activeSource,
    storeState.selectedPath,
  );
  const pathHandlers = useChangesPathHandlers(
    executionRoot,
    storeState.status?.summary.repoRoot,
  );

  return {
    ...storeState,
    containerRef,
    isWideLayout,
    ...discard,
    ...gitActions,
    ...pathHandlers,
  };
}
