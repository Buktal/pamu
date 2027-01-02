/**
 * State and action controller hook for the workspace sidebar:
 * owns filter pills, multi-select state, bulk archive/tag/delete handlers, and dialog targets.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  Thread,
  ThreadExportFormat,
  Workspace,
  WorkspaceRemovePreview,
} from "@pamu/contracts";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { previewWorkspaceRemove } from "@/agent/client";
import type { BatchDeleteTarget } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import { archiveThreadWithUndoToast } from "@/features/shell/thread-menu";
import { executeForkThread } from "@/features/threads/fork";
import {
  archiveWorkspaceThreadsBatch,
  deleteWorkspaceThread,
  deleteWorkspaceThreadsBatch,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  toggleThreadPinned,
  updateWorkspaceThreadsTags,
} from "@/features/workspace/workspaceCommands";
import {
  collectSidebarTags,
  groupThreadsByWorkspace,
  type SidebarStatusFilter,
} from "@/features/workspace/workspaceUtils";
import {
  appToast,
  resolveThreadLiveStatus,
  useThreadActivityStore,
} from "@/state";
import {
  type UseSidebarSelectionResult,
  useSidebarSelection,
} from "./useSidebarSelection";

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

// Owns sidebar status/tag filters and computes filtered workspace groups and visible thread IDs.
function useSidebarFilters(
  workspaces: readonly Workspace[],
  threads: readonly Thread[],
) {
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const runningThreadIds = useThreadActivityStore(
    (state) => state.runningThreadIds,
  );
  const pendingApprovalThreadIds = useThreadActivityStore(
    (state) => state.pendingApprovalThreadIds,
  );
  const unreadOutcomeByThreadId = useThreadActivityStore(
    (state) => state.unreadOutcomeByThreadId,
  );

  const resolveLiveStatus = useCallback(
    (threadId: string) =>
      resolveThreadLiveStatus(
        {
          runningThreadIds,
          pendingApprovalThreadIds,
          unreadOutcomeByThreadId,
        },
        threadId,
      ),
    [pendingApprovalThreadIds, runningThreadIds, unreadOutcomeByThreadId],
  );

  const hasActiveFilter = statusFilter !== "all" || tagFilter !== null;
  const availableTags = useMemo(() => collectSidebarTags(threads), [threads]);
  const grouped = useMemo(
    () =>
      groupThreadsByWorkspace(workspaces, threads, "", {
        status: statusFilter,
        tag: tagFilter,
        resolveLiveStatus,
      }),
    [resolveLiveStatus, statusFilter, tagFilter, threads, workspaces],
  );
  const visibleThreadIds = useMemo(
    () =>
      grouped.groups.flatMap((group) =>
        group.threads.map((thread) => thread.id),
      ),
    [grouped.groups],
  );
  const handleClearFilters = useCallback(() => {
    setStatusFilter("all");
    setTagFilter(null);
  }, []);

  return {
    statusFilter,
    setStatusFilter,
    tagFilter,
    setTagFilter,
    hasActiveFilter,
    availableTags,
    grouped,
    visibleThreadIds,
    handleClearFilters,
  };
}

// Owns single-thread and workspace-group lifecycle handlers plus single-item confirmation modals.
function useSidebarThreadActions(
  startNewThread: (workspaceId?: string | null) => void,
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
    async (workspace: Workspace) => removeWorkspaceFromList(workspace.id),
    [],
  );
  const toggleWorkspaceCollapsed = useCallback((workspaceId: string) => {
    setCollapsedIds((prev) => ({ ...prev, [workspaceId]: !prev[workspaceId] }));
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
    async (thread: Thread, title: string) =>
      (await renameWorkspaceThread(thread.id, title)) !== null,
    [],
  );
  const handleForkThread = useCallback(
    async (thread: Thread, target: ForkThreadTarget) => {
      if (forkingThreadId !== null) return;
      setForkingThreadId(thread.id);
      try {
        await executeForkThread({ sourceThreadId: thread.id, target });
      } finally {
        setForkingThreadId((cur) => (cur === thread.id ? null : cur));
      }
    },
    [forkingThreadId],
  );
  const handleTogglePinThread = useCallback(
    async (thread: Thread, pinned: boolean) => {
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
    async (thread: Thread, options?: DeleteThreadOptions) =>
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

// Owns bulk archive, bulk/single tag editing, and batch active-thread delete workflows.
function useSidebarBulkActions(
  threads: readonly Thread[],
  selection: UseSidebarSelectionResult,
  pendingBatchDelete: BatchDeleteTarget | null,
  setPendingBatchDelete: (target: BatchDeleteTarget | null) => void,
  tagDialogThreadIds: string[],
  setTagDialogThreadIds: (ids: string[]) => void,
) {
  const { t } = useTranslation();
  const [bulkBusy, setBulkBusy] = useState(false);

  const tagDialogThreads = useMemo(() => {
    if (tagDialogThreadIds.length === 0) return [];
    const targetSet = new Set(tagDialogThreadIds);
    return threads.filter((thread) => targetSet.has(thread.id));
  }, [tagDialogThreadIds, threads]);

  const handleToggleBulkSelectThread = useCallback(
    (thread: Thread, shiftKey: boolean) => {
      selection.toggleThreadSelection(thread.id, shiftKey);
    },
    [selection],
  );
  const handleEditSingleThreadTags = useCallback(
    (thread: Thread) => setTagDialogThreadIds([thread.id]),
    [setTagDialogThreadIds],
  );
  const handleBulkEditTags = useCallback(() => {
    if (selection.selectedCount === 0) return;
    setTagDialogThreadIds(Array.from(selection.selectedThreadIds));
  }, [
    selection.selectedCount,
    selection.selectedThreadIds,
    setTagDialogThreadIds,
  ]);
  const handleSaveThreadTags = useCallback(
    async (tagParams: {
      threadIds: string[];
      addTags: string[];
      removeTags: string[];
    }) => (await updateWorkspaceThreadsTags(tagParams)) !== null,
    [],
  );
  const handleBulkArchive = useCallback(async () => {
    if (selection.selectedCount === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const result = await archiveWorkspaceThreadsBatch(
        Array.from(selection.selectedThreadIds),
      );
      if (result && result.archivedThreadIds.length > 0) {
        selection.exitSelectionMode();
      }
    } finally {
      setBulkBusy(false);
    }
  }, [bulkBusy, selection]);
  const handleRequestBulkDelete = useCallback(() => {
    if (selection.selectedCount === 0) return;
    const ids = Array.from(selection.selectedThreadIds);
    setPendingBatchDelete({
      title: t("sidebar.bulkDeleteTargetTitle", { count: ids.length }),
      threadIds: ids,
    });
  }, [
    selection.selectedCount,
    selection.selectedThreadIds,
    setPendingBatchDelete,
    t,
  ]);
  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]) => {
      const result = await deleteWorkspaceThreadsBatch(threadIds);
      if (result !== null) {
        selection.exitSelectionMode();
        return true;
      }
      return false;
    },
    [selection],
  );

  return {
    bulkBusy,
    pendingBatchDelete,
    setPendingBatchDelete,
    tagDialogThreads,
    closeTagDialog: () => setTagDialogThreadIds([]),
    handleToggleBulkSelectThread,
    handleEditSingleThreadTags,
    handleBulkEditTags,
    handleSaveThreadTags,
    handleBulkArchive,
    handleRequestBulkDelete,
    handleConfirmBatchDelete,
  };
}

// Coordinates sidebar filter pills, multi-select bulk actions, thread CRUD handlers, and dialogs.
export function useSidebarController(params: {
  workspaces: readonly Workspace[];
  threads: readonly Thread[];
  startNewThread: (workspaceId?: string | null) => void;
  runExport: (thread: Thread, format: ThreadExportFormat) => Promise<unknown>;
}) {
  const filters = useSidebarFilters(params.workspaces, params.threads);
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);
  const [tagDialogThreadIds, setTagDialogThreadIds] = useState<string[]>([]);
  const selection = useSidebarSelection(filters.visibleThreadIds, {
    escapeDisabled:
      tagDialogThreadIds.length > 0 || pendingBatchDelete !== null,
  });
  const threadActions = useSidebarThreadActions(
    params.startNewThread,
    params.runExport,
  );
  const bulkActions = useSidebarBulkActions(
    params.threads,
    selection,
    pendingBatchDelete,
    setPendingBatchDelete,
    tagDialogThreadIds,
    setTagDialogThreadIds,
  );

  return {
    ...filters,
    ...threadActions,
    ...bulkActions,
    selection,
  };
}
