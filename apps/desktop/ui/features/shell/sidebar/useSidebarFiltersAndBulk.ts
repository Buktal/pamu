/**
 * Sidebar status/tag filter state and explicit selection-mode bulk action hooks
 * (tag editing, batch archive via RPC, and batch delete confirmation).
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BatchDeleteTarget } from "@/components/thread-dialogs";
import {
  bulkArchiveWorkspaceThreads,
  bulkDeleteWorkspaceThreads,
  updateWorkspaceThreadsTags,
} from "@/features/workspace/workspaceBulkCommands";
import {
  collectSidebarTags,
  groupThreadsByWorkspace,
  type SidebarStatusFilter,
} from "@/features/workspace/workspaceUtils";
import { resolveThreadLiveStatus } from "@/state";
import { findOwningSidebarGroupId } from "./SidebarWorkspaceList";
import type { ThreadActivitySnapshot } from "./sidebarAttentionFilter";
import {
  type UseSidebarSelectionResult,
  useSidebarSelection,
} from "./useSidebarSelection";

// Owns sidebar status/tag filters, active-thread group auto-expansion, and filtered thread lists.
export function useSidebarFilters(params: {
  workspaces: readonly Workspace[];
  threads: readonly Thread[];
  activitySnapshot: ThreadActivitySnapshot;
  activeView: string;
  activeThreadId: string | null;
  autoExpandWorkspaceForActiveThread: (
    activeThreadId: string | null,
    ownerGroupId: string | null,
  ) => void;
}) {
  const {
    workspaces,
    threads,
    activitySnapshot,
    activeView,
    activeThreadId,
    autoExpandWorkspaceForActiveThread,
  } = params;
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [tagFilter, setTagFilter] = useState<string | null>(null);

  const resolveLiveStatus = useCallback(
    (threadId: string) => resolveThreadLiveStatus(activitySnapshot, threadId),
    [activitySnapshot],
  );

  const hasActiveFilter = statusFilter !== "all" || tagFilter !== null;
  const availableTags = useMemo(() => collectSidebarTags(threads), [threads]);
  const threadsById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread])),
    [threads],
  );
  const hasActiveThreads = useMemo(
    () => threads.some((thread) => thread.archivedAt === null),
    [threads],
  );
  const grouped = useMemo(
    () =>
      groupThreadsByWorkspace(workspaces, threads, "", {
        status: statusFilter,
        tag: tagFilter,
        resolveLiveStatus,
      }),
    [resolveLiveStatus, statusFilter, tagFilter, threads, workspaces],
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
    threadsById,
    hasActiveThreads,
    effectiveActiveThreadId,
    hasWorkspaces: grouped.groups.length > 0,
    hasAnyWorkspaces: workspaces.length > 0 || hasActiveThreads,
    hasGroups: grouped.groups.length > 0 || grouped.unmatchedThreads.length > 0,
    grouped,
    visibleThreadIds,
    handleClearFilters,
  };
}

// Composes explicit selection-mode state, bulk actions, and unified batch delete confirmation handoff.
export function useSidebarBulkWorkflow(params: {
  threads: readonly Thread[];
  visibleThreadIds: readonly string[];
  batchPendingDelete: BatchDeleteTarget | null;
  onConfirmBatchDelete: (threadIds: string[]) => Promise<boolean>;
  onCloseBatchDelete: () => void;
}) {
  const {
    threads,
    visibleThreadIds,
    batchPendingDelete,
    onConfirmBatchDelete,
    onCloseBatchDelete,
  } = params;
  const [tagDialogThreadIds, setTagDialogThreadIds] = useState<string[]>([]);
  const bulkSelection = useSidebarSelection(visibleThreadIds, {
    escapeDisabled:
      tagDialogThreadIds.length > 0 || batchPendingDelete !== null,
  });
  const bulk = useSidebarBulkActions({
    threads,
    selection: bulkSelection,
    tagDialogThreadIds,
    setTagDialogThreadIds,
  });

  const pendingBatchDelete = bulk.pendingBulkDelete ?? batchPendingDelete;
  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]) => {
      if (bulk.pendingBulkDelete !== null) {
        return bulk.handleConfirmBulkDelete(threadIds);
      }
      return onConfirmBatchDelete(threadIds);
    },
    [bulk, onConfirmBatchDelete],
  );
  const closeBatchDelete = useCallback(() => {
    bulk.closeBulkDelete();
    onCloseBatchDelete();
  }, [bulk, onCloseBatchDelete]);

  return {
    ...bulk,
    bulkSelection,
    pendingBatchDelete,
    handleConfirmBatchDelete,
    closeBatchDelete,
  };
}

// Owns explicit-selection bulk archive, bulk/single tag editing, and batch active-thread delete workflows.
function useSidebarBulkActions(params: {
  threads: readonly Thread[];
  selection: UseSidebarSelectionResult;
  tagDialogThreadIds: string[];
  setTagDialogThreadIds: (ids: string[]) => void;
}) {
  const { threads, selection, tagDialogThreadIds, setTagDialogThreadIds } =
    params;
  const { t } = useTranslation();
  const [bulkBusy, setBulkBusy] = useState(false);
  const [pendingBulkDelete, setPendingBulkDelete] =
    useState<BatchDeleteTarget | null>(null);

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
      const result = await bulkArchiveWorkspaceThreads(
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
    setPendingBulkDelete({
      title: t("sidebar.bulkDeleteTargetTitle", { count: ids.length }),
      threadIds: ids,
    });
  }, [selection.selectedCount, selection.selectedThreadIds, t]);
  const handleConfirmBulkDelete = useCallback(
    async (threadIds: string[]) => {
      const result = await bulkDeleteWorkspaceThreads(threadIds);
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
    pendingBulkDelete,
    closeBulkDelete: useCallback(() => setPendingBulkDelete(null), []),
    tagDialogThreads,
    closeTagDialog: useCallback(
      () => setTagDialogThreadIds([]),
      [setTagDialogThreadIds],
    ),
    handleToggleBulkSelectThread,
    handleEditSingleThreadTags,
    handleBulkEditTags,
    handleSaveThreadTags,
    handleBulkArchive,
    handleRequestBulkDelete,
    handleConfirmBulkDelete,
  };
}
