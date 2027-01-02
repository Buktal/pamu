/**
 * Stateful controller hook backing `Sidebar`: owns workspace/thread queries, persisted collapse
 * state, single-shot active-thread auto-expansion, filter pills, multi-select bulk actions,
 * and thread/workspace action callbacks.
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
import { useTranslation } from "react-i18next";
import { previewWorkspaceRemove } from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import type { BatchDeleteTarget } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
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
  useLayoutStore,
  useNavigationStore,
  useThreadActivityStore,
} from "@/state";
import { findOwningSidebarGroupId } from "./SidebarWorkspaceList";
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
    () => [
      ...grouped.groups.flatMap((group) =>
        group.threads.map((thread) => thread.id),
      ),
      ...grouped.unmatchedThreads.map((thread) => thread.id),
    ],
    [grouped.groups, grouped.unmatchedThreads],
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

// Owns workspace removal confirmation, quick-new-thread uncollapse, and workspace reordering.
function useSidebarWorkspaceActions(
  startNewThread: (workspaceId?: string | null) => void,
  setWorkspaceCollapsed: (workspaceId: string, collapsed: boolean) => void,
) {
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

  return {
    pendingRemoveWorkspace,
    setPendingRemoveWorkspace,
    handleRequestRemoveWorkspace,
    handleConfirmRemoveWorkspace,
    handleQuickNewThread,
    handleReorderWorkspaces,
  };
}

// Wires sidebar workspace/thread queries, persisted collapse state, filters, selection, and actions.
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

  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);
  const [tagDialogThreadIds, setTagDialogThreadIds] = useState<string[]>([]);

  const filters = useSidebarFilters(
    workspacesQuery.workspaces,
    threadsQuery.threads,
  );
  const selection = useSidebarSelection(filters.visibleThreadIds, {
    escapeDisabled:
      tagDialogThreadIds.length > 0 || pendingBatchDelete !== null,
  });

  const effectiveActiveThreadId = activeView === "home" ? activeThreadId : null;
  const activeThreadOwnerGroupId = useMemo(
    () =>
      findOwningSidebarGroupId(
        filters.grouped.groups,
        filters.grouped.unmatchedThreads,
        effectiveActiveThreadId,
      ),
    [
      effectiveActiveThreadId,
      filters.grouped.groups,
      filters.grouped.unmatchedThreads,
    ],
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

  const workspaceActions = useSidebarWorkspaceActions(
    startNewThread,
    setWorkspaceCollapsed,
  );
  const threadActions = useSidebarThreadActions();
  const bulkActions = useSidebarBulkActions(
    threadsQuery.threads,
    selection,
    pendingBatchDelete,
    setPendingBatchDelete,
    tagDialogThreadIds,
    setTagDialogThreadIds,
  );

  return {
    activeView,
    activeWorkspaceId,
    effectiveActiveThreadId,
    collapsedIds,
    toggleWorkspaceCollapsed,
    availableInstanceIds,
    hostActionsAvailable,
    workspacesQuery,
    threadsQuery,
    ...workspaceActions,
    ...filters,
    ...threadActions,
    ...bulkActions,
    selection,
  };
}
