/**
 * Encapsulates single-thread and workspace sidebar mutation callbacks used by Sidebar.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useState,
} from "react";
import { archiveThreadWithUndoToast } from "@/features/shell/thread-menu";
import { executeForkThread } from "@/features/threads/fork";
import {
  deleteWorkspaceThread,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";

export function useSidebarItemCallbacks(params: {
  startNewThread: (workspaceId?: string) => void;
  runExport: (thread: Thread, format: ThreadExportFormat) => Promise<unknown>;
  setCollapsedIds: Dispatch<SetStateAction<Record<string, boolean>>>;
  onRequestRemoveWorkspace: (workspace: Workspace) => void;
}) {
  const {
    startNewThread,
    runExport,
    setCollapsedIds,
    onRequestRemoveWorkspace,
  } = params;
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);

  const handleConfirmRemoveWorkspace = useCallback(
    async (workspace: Workspace): Promise<boolean> =>
      removeWorkspaceFromList(workspace.id),
    [],
  );

  const toggleWorkspaceCollapsed = useCallback(
    (workspaceId: string) => {
      setCollapsedIds((prev) => ({
        ...prev,
        [workspaceId]: !prev[workspaceId],
      }));
    },
    [setCollapsedIds],
  );

  const handleQuickNewThread = useCallback(
    (workspace: Workspace) => {
      setCollapsedIds((prev) =>
        prev[workspace.id] ? { ...prev, [workspace.id]: false } : prev,
      );
      startNewThread(workspace.id);
    },
    [setCollapsedIds, startNewThread],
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

  const handleArchiveThread = useCallback(
    async (thread: Thread): Promise<void> => {
      await archiveThreadWithUndoToast(thread);
    },
    [],
  );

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
    forkingThreadId,
    handleRequestRemoveWorkspace: onRequestRemoveWorkspace,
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
