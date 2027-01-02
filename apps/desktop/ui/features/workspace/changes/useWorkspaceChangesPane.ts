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
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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
import { buildBranchDiffCommentScopeKey } from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  appToast,
  countDiffCommentsByFile,
  selectRootDiffComments,
  useDiffCommentStore,
  useLayoutStore,
  useSettingsStore,
  useWorkbenchSyncStore,
} from "@/state";
import {
  filterChangeEntries,
  useWorkspaceChangesPrefsStore,
} from "./changesFilter";
import { useGitBranchDiff } from "./useGitBranchDiff";
import { useGitHistory } from "./useGitHistory";
import type { ChangesPaneSource } from "./WorkspaceChangesToolbar";

type ChangesPaneMode = "working" | "branch_vs_base" | "history";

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
  const wrapLinesOverride = useWorkspaceGitStore(
    (state) => state.wrapLinesOverride,
  );
  const defaultCodeWordWrap = useSettingsStore(
    (state) => state.settings.codeWordWrap,
  );
  const wrapLines = wrapLinesOverride ?? defaultCodeWordWrap;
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

  const activeWorkingSource: "unstaged" | "staged" =
    activeSource === "staged" ? "staged" : "unstaged";
  const unstagedEntries = status?.unstaged ?? [];
  const stagedEntries = status?.staged ?? [];
  const rawWorkingEntries =
    activeWorkingSource === "staged" ? stagedEntries : unstagedEntries;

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
    activeSource: activeWorkingSource,
    selectedPath,
    diffStyle,
    wrapLines,
    diffLoading,
    diffError,
    activeDiff,
    branchPullRequest,
    unstagedEntries,
    stagedEntries,
    rawWorkingEntries,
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
  onRefreshAuxViews: () => void,
) {
  const { t } = useTranslation();

  const handleSourceChange = useCallback(
    (next: ChangesPaneSource) => {
      onSelectPaneSource(next);
      if (next === "unstaged" || next === "staged") {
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
    onRefreshAuxViews();
  }, [onRefreshAuxViews]);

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

// Tracks History auto-refresh and explicit manual refresh nonces alongside the derived branch signature.
function useAuxViewRefreshNonces(
  status: ReturnType<typeof useChangesStoreState>["status"],
  historyMode: boolean,
) {
  const [historyRefreshNonce, setHistoryRefreshNonce] = useState(0);
  const [branchRefreshNonce, setBranchRefreshNonce] = useState(0);

  const headSignature = `${status?.summary.currentBranch ?? ""}:${status?.summary.headOid ?? ""}:${status?.summary.headCommitMessage ?? ""}`;
  const prevHeadSigRef = useRef(headSignature);
  useEffect(() => {
    if (!historyMode || prevHeadSigRef.current === headSignature) return;
    prevHeadSigRef.current = headSignature;
    setHistoryRefreshNonce((n) => n + 1);
  }, [historyMode, headSignature]);

  const branchSignature = `${headSignature}:${status?.summary.defaultBranch ?? ""}:${status?.summary.aheadCount ?? 0}:${status?.summary.behindCount ?? 0}`;

  const refreshAuxViews = useCallback(() => {
    setHistoryRefreshNonce((n) => n + 1);
    setBranchRefreshNonce((n) => n + 1);
  }, []);

  return {
    historyRefreshNonce,
    branchRefreshNonce,
    branchSignature,
    refreshAuxViews,
  };
}

// Selects isolated per-file comment badge counts for working-tree diffs (excluding plain-file comments) and Branch vs Base.
function useChangesCommentCounts(executionRoot: ExecutionRootContext | null) {
  const rootKey = executionRoot?.rootKey ?? null;
  const branchDiffScopeKey = rootKey
    ? buildBranchDiffCommentScopeKey(rootKey)
    : null;
  const getWorkingTreeComments = useCallback(
    () => selectRootDiffComments(useDiffCommentStore.getState(), rootKey),
    [rootKey],
  );
  const getBranchDiffComments = useCallback(
    () =>
      selectRootDiffComments(
        useDiffCommentStore.getState(),
        branchDiffScopeKey,
      ),
    [branchDiffScopeKey],
  );
  const workingTreeComments = useSyncExternalStore(
    useDiffCommentStore.subscribe,
    getWorkingTreeComments,
    getWorkingTreeComments,
  );
  const branchDiffComments = useSyncExternalStore(
    useDiffCommentStore.subscribe,
    getBranchDiffComments,
    getBranchDiffComments,
  );
  const workingCommentCountByPath = useMemo(
    () =>
      countDiffCommentsByFile(
        workingTreeComments.filter((comment) => comment.side !== "file"),
      ),
    [workingTreeComments],
  );
  const branchCommentCountByPath = useMemo(
    () => countDiffCommentsByFile(branchDiffComments),
    [branchDiffComments],
  );
  return {
    workingCommentCountByPath,
    branchCommentCountByPath,
  };
}

// Filters working-tree entries by `hideTestFiles` and reconciles selection when visibility changes.
function useWorkingTreeFilteredSelection(params: {
  active: boolean;
  activeSource: "unstaged" | "staged";
  rawWorkingEntries: readonly GitChangeEntry[];
  selectedPath: string | null;
  hideTestFiles: boolean;
}) {
  const {
    active,
    activeSource,
    rawWorkingEntries,
    selectedPath,
    hideTestFiles,
  } = params;
  const filtered = useMemo(
    () => filterChangeEntries(rawWorkingEntries, hideTestFiles),
    [rawWorkingEntries, hideTestFiles],
  );
  const selectedEntry = useMemo<GitChangeEntry | null>(
    () => filtered.visible.find((entry) => entry.path === selectedPath) ?? null,
    [selectedPath, filtered.visible],
  );

  useEffect(() => {
    if (!active) return;
    if (filtered.visible.length === 0) {
      if (selectedPath !== null) {
        void workspaceGitStore.getState().selectChange(null, activeSource);
      }
      return;
    }
    if (
      !selectedPath ||
      !filtered.visible.some((entry) => entry.path === selectedPath)
    ) {
      const fallback = filtered.visible[0]?.path ?? null;
      if (fallback !== selectedPath) {
        void workspaceGitStore.getState().selectChange(fallback, activeSource);
      }
    }
  }, [active, activeSource, filtered.visible, selectedPath]);

  return {
    visibleEntries: filtered.visible,
    hiddenTestCount: filtered.hiddenCount,
    selectedEntry,
  };
}

// Composes all reactive state, layout measurements, and action handlers for `WorkspaceChangesPane`.
export function useWorkspaceChangesPane(
  executionRoot: ExecutionRootContext | null,
) {
  const storeState = useChangesStoreState(executionRoot);
  const hideTestFiles = useWorkspaceChangesPrefsStore(
    (state) => state.hideTestFiles,
  );
  const conflictHandoff = useConflictAgentHandoff(
    storeState.status,
    executionRoot?.workspaceId ?? null,
  );
  const { containerRef, isWideLayout } = useWideSplitPane();
  const [paneMode, setPaneMode] = useState<ChangesPaneMode>("working");
  const showWorkingChanges = useCallback(() => setPaneMode("working"), []);
  usePendingChangesFileOpen(executionRoot, storeState, showWorkingChanges);

  const historyMode = paneMode === "history";
  const branchVsBaseMode = paneMode === "branch_vs_base";
  const aux = useAuxViewRefreshNonces(storeState.status, historyMode);
  const commentCounts = useChangesCommentCounts(executionRoot);
  const workingSelection = useWorkingTreeFilteredSelection({
    active: paneMode === "working",
    activeSource: storeState.activeSource,
    rawWorkingEntries: storeState.rawWorkingEntries,
    selectedPath: storeState.selectedPath,
    hideTestFiles,
  });
  const history = useGitHistory(
    executionRoot,
    historyMode,
    aux.historyRefreshNonce,
  );
  const branchDiff = useGitBranchDiff(
    executionRoot,
    branchVsBaseMode,
    hideTestFiles,
    aux.branchRefreshNonce,
    aux.branchSignature,
  );
  const handleSelectPaneSource = useCallback((next: ChangesPaneSource) => {
    setPaneMode(
      next === "history" || next === "branch_vs_base" ? next : "working",
    );
  }, []);
  const handleToggleHideTestFiles = useCallback(
    () => useWorkspaceChangesPrefsStore.getState().toggleHideTestFiles(),
    [],
  );
  const handleShowTestFiles = useCallback(
    () => useWorkspaceChangesPrefsStore.getState().setHideTestFiles(false),
    [],
  );
  const discard = useDiscardConfirmation();
  const gitActions = useChangesGitActions(
    storeState.activeSource,
    storeState.selectedPath,
    handleSelectPaneSource,
    aux.refreshAuxViews,
  );
  const pathHandlers = useChangesPathHandlers(
    executionRoot,
    storeState.status?.summary.repoRoot,
  );

  const paneSource: ChangesPaneSource = historyMode
    ? "history"
    : branchVsBaseMode
      ? "branch_vs_base"
      : storeState.activeSource;

  return {
    ...storeState,
    ...conflictHandoff,
    ...commentCounts,
    hideTestFiles,
    ...workingSelection,
    paneSource,
    historyMode,
    branchVsBaseMode,
    history,
    branchDiff,
    containerRef,
    isWideLayout,
    handleToggleHideTestFiles,
    handleShowTestFiles,
    ...discard,
    ...gitActions,
    ...pathHandlers,
  };
}
