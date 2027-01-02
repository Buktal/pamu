/**
 * Stateful controller hook backing `Sidebar`: owns workspace/thread queries, persisted collapse
 * state, single-shot active-thread auto-expansion, and thread/workspace action callbacks.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  Thread,
  ThreadExportFormat,
  Workspace,
  WorkspaceRemovePreview,
} from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { previewWorkspaceRemove } from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import { useProviderInstances } from "@/features/providers/status";
import { useScheduledTasksSubscription } from "@/features/schedules";
import { archiveThreadWithUndoToast } from "@/features/shell/thread-menu";
import { useThreadExport } from "@/features/threads/export";
import { executeForkThread } from "@/features/threads/fork";
import {
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import {
  deleteWorkspaceThread,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import { groupThreadsByWorkspace } from "@/features/workspace/workspaceUtils";
import { appToast, useLayoutStore, useNavigationStore } from "@/state";
import { findOwningSidebarGroupId } from "./SidebarWorkspaceList";

// Removes empty workspaces immediately and stages a confirmation dialog when records would cascade.
export async function requestRemoveWorkspace(
  workspace: Workspace,
  onStageConfirm: (target: {
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  }) => void,
): Promise<void> {
  try {
    const preview = await previewWorkspaceRemove(workspace.id);
    if (
      preview.activeThreadCount === 0 &&
      preview.archivedThreadCount === 0 &&
      preview.scheduledTaskCount === 0
    ) {
      await removeWorkspaceFromList(workspace.id);
      return;
    }
    onStageConfirm({ workspace, preview });
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.removeWorkspaceFailed");
  }
}

// Bundles sidebar thread mutation callbacks (rename, fork, pin, archive, export, delete).
function useSidebarThreadActions() {
  const { exportingThreadId, runExport } = useThreadExport();
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);
  const [pendingDeleteThread, setPendingDeleteThread] = useState<Thread | null>(
    null,
  );

  const handleRenameThread = useCallback(
    async (thread: Thread, title: string): Promise<boolean> =>
      (await renameWorkspaceThread(thread.id, title)) !== null,
    [],
  );
  const handleForkThread = useCallback(
    async (thread: Thread, target: ForkThreadTarget): Promise<void> => {
      if (forkingThreadId !== null) return;
      setForkingThreadId(thread.id);
      try {
        await executeForkThread({ sourceThreadId: thread.id, target });
      } finally {
        setForkingThreadId((current) =>
          current === thread.id ? null : current,
        );
      }
    },
    [forkingThreadId],
  );
  const handleTogglePinThread = useCallback(
    async (thread: Thread, pinned: boolean): Promise<void> => {
      await toggleThreadPinned(thread.id, pinned);
    },
    [],
  );
  const handleArchiveThread = useCallback(async (thread: Thread) => {
    await archiveThreadWithUndoToast(thread);
  }, []);
  const handleExportThread = useCallback(
    (thread: Thread, format: ThreadExportFormat) => {
      void runExport(thread, format);
    },
    [runExport],
  );
  const handleConfirmDeleteThread = useCallback(
    async (thread: Thread, options?: DeleteThreadOptions): Promise<boolean> =>
      (await deleteWorkspaceThread(thread, { options })) !== null,
    [],
  );

  return {
    exportingThreadId,
    forkingThreadId,
    pendingDeleteThread,
    setPendingDeleteThread,
    handleRenameThread,
    handleForkThread,
    handleTogglePinThread,
    handleArchiveThread,
    handleExportThread,
    handleConfirmDeleteThread,
  };
}

// Wires sidebar workspace/thread queries, persisted collapse state, and action handlers.
export function useSidebarController() {
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const startNewThread = useNavigationStore((state) => state.startNewThread);
  const collapsedIds = useLayoutStore((state) => state.collapsedWorkspaceIds);
  const toggleWorkspaceCollapsed = useLayoutStore(
    (state) => state.toggleWorkspaceCollapsed,
  );
  const setWorkspaceCollapsed = useLayoutStore(
    (state) => state.setWorkspaceCollapsed,
  );
  const autoExpandWorkspaceForActiveThread = useLayoutStore(
    (state) => state.autoExpandWorkspaceForActiveThread,
  );

  const { instances } = useProviderInstances();
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const workspacesQuery = useWorkspacesQuery();
  const threadsQuery = useThreadsQuery();
  const hostActionsAvailable = isDesktopHost();
  useScheduledTasksSubscription(hostActionsAvailable);

  const [pendingRemoveWorkspace, setPendingRemoveWorkspace] = useState<{
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null>(null);

  const grouped = useMemo(
    () =>
      groupThreadsByWorkspace(
        workspacesQuery.workspaces,
        threadsQuery.threads,
        "",
      ),
    [threadsQuery.threads, workspacesQuery.workspaces],
  );
  const effectiveActiveThreadId = activeView === "home" ? activeThreadId : null;
  const activeThreadOwnerGroupId = useMemo(
    () =>
      findOwningSidebarGroupId(
        grouped.groups,
        grouped.unmatchedThreads,
        effectiveActiveThreadId,
      ),
    [effectiveActiveThreadId, grouped.groups, grouped.unmatchedThreads],
  );

  useEffect(() => {
    if (activeView !== "home") return;
    autoExpandWorkspaceForActiveThread(
      activeThreadId,
      activeThreadOwnerGroupId,
    );
  }, [
    activeThreadId,
    activeThreadOwnerGroupId,
    activeView,
    autoExpandWorkspaceForActiveThread,
  ]);

  const handleRequestRemoveWorkspace = useCallback((workspace: Workspace) => {
    void requestRemoveWorkspace(workspace, setPendingRemoveWorkspace);
  }, []);
  const handleConfirmRemoveWorkspace = useCallback(
    async (workspace: Workspace): Promise<boolean> =>
      removeWorkspaceFromList(workspace.id),
    [],
  );
  const handleQuickNewThread = useCallback(
    (workspace: Workspace) => {
      setWorkspaceCollapsed(workspace.id, false);
      startNewThread(workspace.id);
    },
    [setWorkspaceCollapsed, startNewThread],
  );
  const handleReorderWorkspaces = useCallback((nextIds: string[]) => {
    void reorderWorkspaceList(nextIds);
  }, []);

  const threadActions = useSidebarThreadActions();

  return {
    activeView,
    activeWorkspaceId,
    effectiveActiveThreadId,
    collapsedIds,
    toggleWorkspaceCollapsed,
    availableInstanceIds,
    hostActionsAvailable,
    grouped,
    workspacesQuery,
    threadsQuery,
    pendingRemoveWorkspace,
    setPendingRemoveWorkspace,
    handleRequestRemoveWorkspace,
    handleConfirmRemoveWorkspace,
    handleQuickNewThread,
    handleReorderWorkspaces,
    ...threadActions,
  };
}
