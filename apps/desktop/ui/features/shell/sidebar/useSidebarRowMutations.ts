/**
 * Encapsulates single-thread and workspace mutation state and callbacks for the sidebar tree.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  Thread,
  ThreadExportFormat,
  Workspace,
  WorkspaceRemovePreview,
} from "@pamu/contracts";
import { useCallback, useState } from "react";
import { previewWorkspaceRemove } from "@/agent/client";
import { archiveThreadWithUndoToast } from "@/features/shell/thread-menu";
import { executeForkThread } from "@/features/threads/fork";
import {
  deleteWorkspaceThread,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import { appToast } from "@/state";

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

// Bundles single-thread and workspace mutation callbacks for the sidebar tree.
export function useSidebarRowMutations(
  startNewThread: (workspaceId?: string) => void,
  runExport: (thread: Thread, format: ThreadExportFormat) => Promise<unknown>,
) {
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);
  const [pendingDeleteThread, setPendingDeleteThread] = useState<Thread | null>(
    null,
  );
  const [pendingRemoveWorkspace, setPendingRemoveWorkspace] = useState<{
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null>(null);

  const handleRequestRemoveWorkspace = useCallback((workspace: Workspace) => {
    void requestRemoveWorkspace(workspace, setPendingRemoveWorkspace);
  }, []);

  const handleConfirmRemoveWorkspace = useCallback(
    async (workspace: Workspace): Promise<boolean> =>
      removeWorkspaceFromList(workspace.id),
    [],
  );

  const toggleWorkspaceCollapsed = useCallback((workspaceId: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [workspaceId]: !prev[workspaceId],
    }));
  }, []);

  const handleQuickNewThread = useCallback(
    (workspace: Workspace) => {
      setCollapsedIds((prev) =>
        prev[workspace.id] ? { ...prev, [workspace.id]: false } : prev,
      );
      startNewThread(workspace.id);
    },
    [startNewThread],
  );

  const handleReorderWorkspaces = useCallback((nextIds: string[]) => {
    void reorderWorkspaceList(nextIds);
  }, []);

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
    collapsedIds,
    forkingThreadId,
    pendingDeleteThread,
    setPendingDeleteThread,
    pendingRemoveWorkspace,
    setPendingRemoveWorkspace,
    handleRequestRemoveWorkspace,
    handleConfirmRemoveWorkspace,
    toggleWorkspaceCollapsed,
    handleQuickNewThread,
    handleReorderWorkspaces,
    handleRenameThread,
    handleForkThread,
    handleTogglePinThread,
    handleArchiveThread,
    handleExportThread,
    handleConfirmDeleteThread,
  };
}
