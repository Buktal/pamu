/**
 * Connects the TitleBar unified thread action menu to live activity status, fork availability,
 * export state, host log paths, and single-source workspace/thread lifecycle commands.
 */

import type {
  ForkThreadTarget,
  Thread,
  ThreadSnapshot,
  Workspace,
} from "@pamu/contracts";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import { useProviderInstances } from "@/features/providers/status";
import {
  archiveThreadWithUndoToast,
  buildSharedThreadMenuCallbacks,
  resolveActiveLogFilePath,
  resolveThreadExecutionPath,
  type ThreadActionGitBranchMenuConfig,
} from "@/features/shell/thread-menu";
import { useThreadExport } from "@/features/threads/export";
import {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
  type ForkThreadOptions,
} from "@/features/threads/fork";
import { useWorkspaceGitStore } from "@/features/workspace/git";
import {
  filterAndSortLocalBranches,
  isGitWorkflowAvailable,
  resolveGitBranchLabel,
} from "@/features/workspace/git-workflow/gitWorkflowModel";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "@/features/workspace/git-workflow/gitWorkflowStore";
import {
  renameWorkspaceThread,
  restoreWorkspaceThread,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import { writeClipboardText } from "@/lib/clipboard";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import {
  appToast,
  resolveThreadLiveStatus,
  type ThreadStageMode,
  useSettingsStore,
  useThreadActivityStore,
  useWorkbenchSyncStore,
} from "@/state";
import type { TitleBarThreadTitleMenuConfig } from "./TitleBarThreadTitle";

// Builds the Git branch switching submenu config for the TitleBar thread action dropdown.
function useTitleBarGitBranchMenu(): ThreadActionGitBranchMenuConfig | null {
  const status = useWorkspaceGitStore((state) => state.status);
  const branchesResult = useGitWorkflowStore((state) => state.branchesResult);
  const loadingBranches = useGitWorkflowStore((state) => state.loadingBranches);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);
  const visible = isGitWorkflowAvailable(status);

  return useMemo(() => {
    if (!visible) return null;
    const headInfo = resolveGitBranchLabel(status?.summary ?? null);
    const currentBranchName =
      status?.summary.currentBranch ?? branchesResult?.currentBranch ?? null;
    const raw = (branchesResult?.branches ?? []).map((branch) => ({
      ...branch,
      isCurrent:
        !headInfo.isDetached &&
        currentBranchName !== null &&
        branch.name === currentBranchName,
    }));
    const sorted = filterAndSortLocalBranches(raw, "");
    return {
      currentBranch: headInfo.isDetached
        ? (headInfo.shortOid ?? null)
        : currentBranchName,
      branches: sorted.map((branch) => ({
        name: branch.name,
        isCurrent: branch.isCurrent,
      })),
      loading: loadingBranches,
      disabled: mutationPending,
      onLoadBranches: () => {
        void gitWorkflowStore.getState().loadBranches({ force: true });
      },
      onSelectBranch: (branchName: string) => {
        void gitWorkflowStore.getState().requestSwitchBranch(branchName);
      },
      onCreateBranch: () => {
        gitWorkflowStore.getState().openCreateBranchDialog();
      },
    };
  }, [
    branchesResult?.branches,
    branchesResult?.currentBranch,
    loadingBranches,
    mutationPending,
    status,
    visible,
  ]);
}

// Provides rename, pin, fork, archive, and restore callbacks shared by the TitleBar thread menu.
function useTitleBarThreadLifecycleActions() {
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);

  const handleRename = useCallback(
    async (target: Thread, nextTitle: string): Promise<boolean> => {
      const updated = await renameWorkspaceThread(target.id, nextTitle);
      return updated !== null;
    },
    [],
  );

  const handleTogglePin = useCallback(
    async (target: Thread, pinned: boolean): Promise<void> => {
      await toggleThreadPinned(target.id, pinned);
    },
    [],
  );

  const handleFork = useCallback(
    async (
      target: Thread,
      forkTarget: ForkThreadTarget,
      options?: ForkThreadOptions,
    ): Promise<void> => {
      if (forkingThreadId !== null) return;
      setForkingThreadId(target.id);
      try {
        await executeForkThread({
          sourceThreadId: target.id,
          target: forkTarget,
          carryUncommittedChanges: options?.carryUncommittedChanges,
        });
      } finally {
        setForkingThreadId((current) =>
          current === target.id ? null : current,
        );
      }
    },
    [forkingThreadId],
  );

  const handleArchive = useCallback(async (target: Thread): Promise<void> => {
    await archiveThreadWithUndoToast(target);
  }, []);

  const handleRestore = useCallback(async (target: Thread): Promise<void> => {
    await restoreWorkspaceThread(target.id);
  }, []);

  return {
    forkingThreadId,
    handleRename,
    handleTogglePin,
    handleFork,
    handleArchive,
    handleRestore,
  };
}

// Builds TitleBar thread menu props wired to the same shared actions used by sidebar context menus.
export function useTitleBarThreadMenu(params: {
  thread: Thread | null;
  snapshot?: ThreadSnapshot | null;
  workspace: Workspace | null;
  workspaceAvailable: boolean;
  isGitRepo: boolean;
  stageMode?: ThreadStageMode;
  traceNativeSession?: string | null;
  onRequestDelete: (thread: Thread) => void;
}): TitleBarThreadTitleMenuConfig | null {
  const {
    thread,
    snapshot = null,
    workspace,
    workspaceAvailable,
    isGitRepo,
    stageMode = "chat",
    traceNativeSession = null,
    onRequestDelete,
  } = params;
  const { t } = useTranslation();
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const { instances } = useProviderInstances();
  const { exportingThreadId, runExport } = useThreadExport();
  const lifecycle = useTitleBarThreadLifecycleActions();
  const gitBranchMenu = useTitleBarGitBranchMenu();
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const gitRootKey = useWorkspaceGitStore((state) => state.rootKey);

  const liveStatus = useThreadActivityStore((state) =>
    thread ? resolveThreadLiveStatus(state, thread.id) : "idle",
  );
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const logFilePath = resolveActiveLogFilePath(hostInfo.logDir);
  const hostActionsAvailable = isDesktopHost();

  if (!thread) return null;

  const executionPath = resolveThreadExecutionPath(thread);
  const workspaceId = workspace?.id ?? thread.workspaceId ?? null;
  const threadRootKey = workspaceId
    ? buildExecutionRootKey(workspaceId, thread.worktreePath)
    : null;
  const canCarryUncommittedChanges =
    isGitRepo &&
    threadRootKey !== null &&
    gitRootKey === threadRootKey &&
    Boolean(gitStatus?.summary.available && gitStatus.summary.dirty);
  const resolvedNativeSession =
    traceNativeSession ??
    snapshot?.thread.nativeSessionId ??
    thread.nativeSessionId ??
    null;
  const forkAvailability = workspace
    ? evaluateSidebarThreadForkAvailability({
        thread,
        workspace,
        availableInstanceIds,
      })
    : undefined;

  return {
    thread,
    liveStatus,
    platform: hostInfo.platform,
    isGitRepo,
    canCarryUncommittedChanges,
    forkAvailability,
    isForking: lifecycle.forkingThreadId === thread.id,
    isExporting: exportingThreadId === thread.id,
    logFilePath,
    hostActionsAvailable,
    workspaceAvailable,
    onRename: lifecycle.handleRename,
    onTogglePin: lifecycle.handleTogglePin,
    onFork: lifecycle.handleFork,
    onArchive: lifecycle.handleArchive,
    onRestore: lifecycle.handleRestore,
    onManageWorktrees:
      isGitRepo && workspaceId
        ? () => {
            useWorkbenchSyncStore
              .getState()
              .requestOpenManageWorktrees(workspaceId);
          }
        : undefined,
    gitBranchMenu,
    onCopyExternalSession:
      stageMode === "trace" && resolvedNativeSession
        ? () => {
            void writeClipboardText(resolvedNativeSession).then((ok) => {
              if (ok) appToast.success(t("trace.copiedExternalSession"));
            });
          }
        : undefined,
    ...buildSharedThreadMenuCallbacks({
      thread,
      snapshot,
      executionPath,
      logFilePath,
      workspaceAvailable,
      hostActionsAvailable,
    }),
    onExport: (target, format) => {
      void runExport(target, format);
    },
    onRequestDelete,
  };
}
