/**
 * Stateful view-model hooks supporting `WorkspaceChangesPane`.
 * Coordinates Git store subscriptions, discard confirmation state, remote/stash actions,
 * and execution-root path actions while keeping `WorkspaceChangesPane.tsx` focused on layout.
 */
import type {
  GitChangeEntry,
  GitDiffScope,
  GitPullStrategy,
} from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  buildWorkingTreeConflictPrompt,
  dispatchGitConflictPromptToActiveThread,
  extractConflictedPathsFromStatus,
  useConflictAgentAvailability,
} from "@/features/workspace/delivery/gitConflictAgentActions";
import {
  useWorkspaceGitStore,
  workspaceGitStore,
} from "@/features/workspace/git";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "@/features/workspace/git-workflow/gitWorkflowStore";
import { useWideSplitPane } from "@/features/workspace/pane/useWideSplitPane";
import { useWorkspacePathActions } from "@/features/workspace/pane/useWorkspacePathActions";
import {
  getExecutionRootPullRequestSlice,
  pullRequestStore,
  usePullRequestStore,
} from "@/features/workspace/pull-requests";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { appToast, useLayoutStore, useWorkbenchSyncStore } from "@/state";
import { useGitHistory } from "./useGitHistory";
import type { ChangesPaneSource } from "./WorkspaceChangesToolbar";

// Reads workspace Git and branch PR selectors for the active execution root.
function useChangesStoreState(executionRoot: ExecutionRootContext | null) {
  const status = useWorkspaceGitStore((state) => state.status);
  const loading = useWorkspaceGitStore((state) => state.loading);
  const refreshing = useWorkspaceGitStore((state) => state.refreshing);
  const mutating = useWorkspaceGitStore((state) => state.mutating);
  const remoteSyncing = useWorkspaceGitStore((state) => state.remoteSyncing);
  const cancellingRemoteSync = useWorkspaceGitStore(
    (state) => state.cancellingRemoteSync,
  );
  const remoteSyncDiverged = useWorkspaceGitStore(
    (state) => state.remoteSyncDiverged,
  );
  const pushDialogOpen = useGitWorkflowStore((state) => state.pushDialogOpen);
  const pushing = useGitWorkflowStore((state) => state.pushing);
  const cancellingPush = useGitWorkflowStore((state) => state.cancellingPush);
  const backgroundPushing = pushing && !pushDialogOpen;
  const error = useWorkspaceGitStore((state) => state.error);
  const mutationError = useWorkspaceGitStore((state) => state.mutationError);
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
    remoteSyncing,
    cancellingRemoteSync,
    remoteSyncDiverged,
    backgroundPushing,
    cancellingPush,
    error,
    mutationError,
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
  onSelectPaneSource: (next: ChangesPaneSource) => void,
  onRefreshHistory: () => void,
) {
  const { t } = useTranslation();

  const handleSourceChange = useCallback(
    (next: ChangesPaneSource) => {
      onSelectPaneSource(next);
      if (next !== "history") {
        void workspaceGitStore.getState().setActiveSource(next);
      }
    },
    [onSelectPaneSource],
  );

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
      .then((result) => {
        if (!result) return;
        if (result.status === "ok") {
          appToast.info(t("git.fetchedRemoteNotice"));
        } else if (result.status === "cancelled") {
          appToast.info(t("git.remoteSyncCancelledNotice"));
        }
      });
  }, [t]);

  const handlePullRemote = useCallback(
    (strategy?: GitPullStrategy) => {
      void workspaceGitStore
        .getState()
        .pullRemote(strategy)
        .then((result) => {
          if (!result) return;
          if (result.status === "ok") {
            const noticeKey =
              strategy === "merge"
                ? "git.pulledRemoteMergeNotice"
                : strategy === "rebase"
                  ? "git.pulledRemoteRebaseNotice"
                  : "git.pulledRemoteNotice";
            appToast.info(t(noticeKey));
          } else if (result.status === "conflict") {
            onSelectPaneSource("unstaged");
          } else if (result.status === "cancelled") {
            appToast.info(t("git.remoteSyncCancelledNotice"));
          }
        });
    },
    [onSelectPaneSource, t],
  );

  const handleDismissRemoteSyncDiverged = useCallback(() => {
    workspaceGitStore.getState().dismissRemoteSyncDiverged();
  }, []);

  const handleCancelActivePush = useCallback(() => {
    void gitWorkflowStore.getState().cancelActivePush();
  }, []);

  const handleCancelRemoteSync = useCallback(() => {
    void workspaceGitStore.getState().cancelRemoteSync();
  }, []);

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
    onRefreshHistory();
  }, [onRefreshHistory]);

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
    handleDismissRemoteSyncDiverged,
    handleCancelRemoteSync,
    handleCancelActivePush,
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
      useWorkbenchSyncStore.getState().requestRevealWorkspaceEntry({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        rootKey: executionRoot.rootKey,
        relativePath: entry.workspaceRelativePath,
        kind: "file",
      });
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

// Consumes queued Changes diff open requests, falling back to Files preview when the file is clean.
function usePendingChangesFileOpen(
  executionRoot: ExecutionRootContext | null,
  storeState: ReturnType<typeof useChangesStoreState>,
  onShowWorkingChanges: () => void,
) {
  const pendingChangesFileOpen = useWorkbenchSyncStore(
    (state) => state.pendingChangesFileOpen,
  );

  useEffect(() => {
    if (
      !executionRoot ||
      !pendingChangesFileOpen ||
      pendingChangesFileOpen.rootKey !== executionRoot.rootKey ||
      storeState.loading ||
      storeState.status === null
    ) {
      return;
    }
    const sync = useWorkbenchSyncStore.getState();
    sync.consumePendingChangesFileOpen(pendingChangesFileOpen.seq);
    const rel = pendingChangesFileOpen.relativePath.replace(/\\/g, "/");
    const matchesEntry = (entry: GitChangeEntry) =>
      entry.workspaceRelativePath === rel ||
      entry.path === rel ||
      entry.path.endsWith(`/${rel}`);
    const unstagedMatch = storeState.unstagedEntries.find(matchesEntry);
    if (unstagedMatch) {
      onShowWorkingChanges();
      void workspaceGitStore
        .getState()
        .selectChange(unstagedMatch.path, "unstaged");
      return;
    }
    const stagedMatch = storeState.stagedEntries.find(matchesEntry);
    if (stagedMatch) {
      onShowWorkingChanges();
      void workspaceGitStore
        .getState()
        .selectChange(stagedMatch.path, "staged");
      return;
    }
    useLayoutStore.getState().openSidePaneTab("files");
    sync.requestOpenWorkspaceFile({
      workspaceId: executionRoot.workspaceId,
      worktreePath: executionRoot.worktreePath,
      rootKey: executionRoot.rootKey,
      relativePath: rel,
    });
  }, [
    executionRoot,
    onShowWorkingChanges,
    pendingChangesFileOpen,
    storeState.loading,
    storeState.stagedEntries,
    storeState.status,
    storeState.unstagedEntries,
  ]);
}

// Coordinates active-thread availability and one-click Git conflict handoff to the active agent.
function useConflictAgentHandoff(
  status: ReturnType<typeof useChangesStoreState>["status"],
  targetWorkspaceId: string | null,
) {
  const { t } = useTranslation();
  const [dispatchingConflict, setDispatchingConflict] = useState(false);
  const availability = useConflictAgentAvailability({
    dispatching: dispatchingConflict,
    targetWorkspaceId,
  });

  const handleResolveConflictsWithAgent = useCallback(async () => {
    if (!status || dispatchingConflict) return;
    const conflictedPaths = extractConflictedPathsFromStatus(status);
    const prompt = buildWorkingTreeConflictPrompt({
      operationInProgress: status.summary.operationInProgress,
      currentBranch: status.summary.currentBranch,
      conflictedFiles: conflictedPaths,
    });
    setDispatchingConflict(true);
    try {
      const ok = await dispatchGitConflictPromptToActiveThread({
        prompt,
        fallbackError: String(t("git.conflictSendToAgentFailed")),
        targetWorkspaceId,
      });
      if (ok) {
        appToast.success(String(t("git.conflictSendToAgentSuccess")));
      }
    } finally {
      setDispatchingConflict(false);
    }
  }, [dispatchingConflict, status, t, targetWorkspaceId]);

  return {
    conflictAgentAvailability: availability,
    dispatchingConflict,
    handleResolveConflictsWithAgent,
  };
}

// Composes all reactive state, layout measurements, and action handlers for `WorkspaceChangesPane`.
export function useWorkspaceChangesPane(
  executionRoot: ExecutionRootContext | null,
) {
  const storeState = useChangesStoreState(executionRoot);
  const conflictHandoff = useConflictAgentHandoff(
    storeState.status,
    executionRoot?.workspaceId ?? null,
  );
  const { containerRef, isWideLayout } = useWideSplitPane();
  const [historyMode, setHistoryMode] = useState(false);
  const [historyRefreshNonce, setHistoryRefreshNonce] = useState(0);
  const showWorkingChanges = useCallback(() => setHistoryMode(false), []);
  usePendingChangesFileOpen(executionRoot, storeState, showWorkingChanges);

  // Refresh history automatically when Git status metadata updates (e.g., commit, amend, branch switch).
  const headSignature = `${storeState.status?.summary.currentBranch ?? ""}:${storeState.status?.summary.headOid ?? ""}:${storeState.status?.summary.headCommitMessage ?? ""}`;
  const prevHeadSigRef = useRef(headSignature);
  useEffect(() => {
    if (!historyMode || prevHeadSigRef.current === headSignature) return;
    prevHeadSigRef.current = headSignature;
    setHistoryRefreshNonce((n) => n + 1);
  }, [historyMode, headSignature]);

  const history = useGitHistory(
    executionRoot,
    historyMode,
    historyRefreshNonce,
  );
  const handleSelectPaneSource = useCallback((next: ChangesPaneSource) => {
    setHistoryMode(next === "history");
  }, []);
  const handleRefreshHistory = useCallback(() => {
    setHistoryRefreshNonce((n) => n + 1);
  }, []);

  const discard = useDiscardConfirmation();
  const gitActions = useChangesGitActions(
    storeState.activeSource,
    storeState.selectedPath,
    handleSelectPaneSource,
    handleRefreshHistory,
  );
  const pathHandlers = useChangesPathHandlers(
    executionRoot,
    storeState.status?.summary.repoRoot,
  );

  const paneSource: ChangesPaneSource = historyMode
    ? "history"
    : storeState.activeSource;

  return {
    ...storeState,
    ...conflictHandoff,
    paneSource,
    historyMode,
    history,
    containerRef,
    isWideLayout,
    ...discard,
    ...gitActions,
    ...pathHandlers,
  };
}
