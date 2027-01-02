/**
 * Encapsulates sidebar status/tag filtering, multi-select mode (click, Shift-range, select-all,
 * Escape exit), bulk archive with Undo toast, bulk/single tag editing, and bulk delete staging.
 */

import type { Thread } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BatchDeleteTarget } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import {
  batchArchiveWorkspaceThreads,
  batchDeleteWorkspaceThreads,
  batchRestoreWorkspaceThreads,
  batchUpdateWorkspaceThreadTags,
  updateWorkspaceThreadTags,
} from "@/features/workspace/workspaceThreadBatchCommands";
import {
  appToast,
  resolveThreadLiveStatus,
  UNMATCHED_THREADS_GROUP_ID,
  useThreadActivityStore,
} from "@/state";
import {
  collectSidebarTags,
  computeMultiSelectUpdate,
  filterSidebarWorkspaceGroups,
  matchesSidebarFilters,
  type SidebarStatusFilter,
  type SidebarWorkspaceGroupData,
} from "./sidebarFilterUtils";
import type { ThreadTagDialogTarget } from "./ThreadTagDialog";

const EMPTY_THREADS: readonly Thread[] = [];

function useSidebarFilterState(
  groups: readonly SidebarWorkspaceGroupData[],
  unmatchedThreads: readonly Thread[],
  threads: readonly Thread[],
  collapsedIds: Readonly<Record<string, boolean | undefined>>,
) {
  const pendingApprovalThreadIds = useThreadActivityStore(
    (state) => state.pendingApprovalThreadIds,
  );
  const pendingSideChatApprovalByThreadId = useThreadActivityStore(
    (state) => state.pendingSideChatApprovalByThreadId,
  );
  const runningThreadIds = useThreadActivityStore(
    (state) => state.runningThreadIds,
  );
  const unreadOutcomeByThreadId = useThreadActivityStore(
    (state) => state.unreadOutcomeByThreadId,
  );

  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [selectedTagKeys, setSelectedTagKeys] = useState<Set<string>>(
    () => new Set(),
  );

  const availableTags = useMemo(() => collectSidebarTags(threads), [threads]);
  const suggestedTagLabels = useMemo(
    () => availableTags.map((item) => item.label),
    [availableTags],
  );
  const hasActiveFilter = statusFilter !== "all" || selectedTagKeys.size > 0;

  const resolveStatus = useCallback(
    (threadId: string) =>
      resolveThreadLiveStatus(
        {
          pendingApprovalThreadIds,
          pendingSideChatApprovalByThreadId,
          runningThreadIds,
          unreadOutcomeByThreadId,
        },
        threadId,
      ),
    [
      pendingApprovalThreadIds,
      pendingSideChatApprovalByThreadId,
      runningThreadIds,
      unreadOutcomeByThreadId,
    ],
  );

  const filteredGroups = useMemo(
    () =>
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        statusFilter,
        selectedTagKeys,
      ),
    [groups, resolveStatus, selectedTagKeys, statusFilter],
  );

  const filteredUnmatchedThreads = useMemo(
    () =>
      hasActiveFilter
        ? unmatchedThreads.filter((thread) =>
            matchesSidebarFilters(
              thread,
              resolveStatus(thread.id),
              statusFilter,
              selectedTagKeys,
            ),
          )
        : [...unmatchedThreads],
    [
      hasActiveFilter,
      resolveStatus,
      selectedTagKeys,
      statusFilter,
      unmatchedThreads,
    ],
  );

  const orderedVisibleIds = useMemo(() => {
    const ids: string[] = [];
    for (const group of filteredGroups) {
      if (collapsedIds[group.workspace.id]) continue;
      for (const thread of group.threads) {
        ids.push(thread.id);
      }
    }
    if (!collapsedIds[UNMATCHED_THREADS_GROUP_ID]) {
      for (const thread of filteredUnmatchedThreads) {
        ids.push(thread.id);
      }
    }
    return ids;
  }, [collapsedIds, filteredGroups, filteredUnmatchedThreads]);

  const toggleTagFilter = useCallback((tagKey: string) => {
    setSelectedTagKeys((prev) => {
      const next = new Set(prev);
      if (next.has(tagKey)) next.delete(tagKey);
      else next.add(tagKey);
      return next;
    });
  }, []);

  const clearFilters = useCallback(() => {
    setStatusFilter("all");
    setSelectedTagKeys(new Set());
  }, []);

  return {
    statusFilter,
    setStatusFilter,
    selectedTagKeys,
    availableTags,
    suggestedTagLabels,
    hasActiveFilter,
    filteredGroups,
    filteredUnmatchedThreads,
    orderedVisibleIds,
    toggleTagFilter,
    clearFilters,
  };
}

function useSidebarSelectionState(
  orderedVisibleIds: readonly string[],
  hasBlockingModalOpen: boolean,
) {
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (selectedThreadIds.size === 0) return;
    const visibleSet = new Set(orderedVisibleIds);
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedThreadIds) {
      if (visibleSet.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setSelectedThreadIds(next);
  }, [orderedVisibleIds, selectedThreadIds]);

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setSelectedThreadIds(new Set());
    setSelectionAnchorId(null);
  }, []);

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode((prev) => {
      if (prev) {
        setSelectedThreadIds(new Set());
        setSelectionAnchorId(null);
      }
      return !prev;
    });
  }, []);

  useEffect(() => {
    if (!selectionMode || hasBlockingModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      exitSelectionMode();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [exitSelectionMode, hasBlockingModalOpen, selectionMode]);

  const toggleThreadSelection = useCallback(
    (thread: Thread, shiftKey: boolean) => {
      const { nextSelection, nextAnchorId } = computeMultiSelectUpdate({
        orderedVisibleIds,
        currentSelection: selectedThreadIds,
        anchorId: selectionAnchorId,
        targetId: thread.id,
        shiftKey,
      });
      setSelectedThreadIds(nextSelection);
      setSelectionAnchorId(nextAnchorId);
    },
    [orderedVisibleIds, selectedThreadIds, selectionAnchorId],
  );

  const allVisibleSelected =
    orderedVisibleIds.length > 0 &&
    orderedVisibleIds.every((id) => selectedThreadIds.has(id));

  const toggleSelectAllVisible = useCallback(() => {
    if (allVisibleSelected) {
      setSelectedThreadIds(new Set());
      setSelectionAnchorId(null);
      return;
    }
    setSelectedThreadIds(new Set(orderedVisibleIds));
    setSelectionAnchorId(orderedVisibleIds[0] ?? null);
  }, [allVisibleSelected, orderedVisibleIds]);

  return {
    selectionMode,
    selectedThreadIds,
    allVisibleSelected,
    exitSelectionMode,
    toggleSelectionMode,
    toggleThreadSelection,
    toggleSelectAllVisible,
  };
}

function useSidebarBulkActions(params: {
  threads: readonly Thread[];
  selectedThreadIds: ReadonlySet<string>;
  exitSelectionMode: () => void;
  setTagDialogTarget: (target: ThreadTagDialogTarget | null) => void;
  setPendingBatchDelete: (target: BatchDeleteTarget | null) => void;
}) {
  const {
    threads,
    selectedThreadIds,
    exitSelectionMode,
    setTagDialogTarget,
    setPendingBatchDelete,
  } = params;
  const { t } = useTranslation();
  const [bulkBusy, setBulkBusy] = useState(false);

  const selectedThreads = useMemo(() => {
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const out: Thread[] = [];
    for (const id of selectedThreadIds) {
      const thread = byId.get(id);
      if (thread) out.push(thread);
    }
    return out;
  }, [selectedThreadIds, threads]);

  const handleBulkArchiveSelected = useCallback(async () => {
    if (bulkBusy || selectedThreadIds.size === 0) return;
    setBulkBusy(true);
    try {
      const result = await batchArchiveWorkspaceThreads([...selectedThreadIds]);
      if (!result) return;
      const archivedIds = result.archivedThreadIds;
      const skippedCount = result.skippedThreadIds.length;
      if (archivedIds.length > 0) {
        const toastText =
          skippedCount > 0
            ? t("sidebar.bulkArchivedPartialToast", {
                archived: archivedIds.length,
                skipped: skippedCount,
              })
            : t("sidebar.bulkArchivedToast", { count: archivedIds.length });
        appToast.info(toastText, {
          action: {
            label: t("sidebar.undoArchiveAction"),
            onClick: () => {
              void batchRestoreWorkspaceThreads(archivedIds);
            },
          },
        });
        exitSelectionMode();
      } else if (skippedCount > 0) {
        appToast.info(
          t("sidebar.bulkArchiveAllSkippedToast", { count: skippedCount }),
        );
      }
    } finally {
      setBulkBusy(false);
    }
  }, [bulkBusy, exitSelectionMode, selectedThreadIds, t]);

  const openSingleTagDialog = useCallback(
    (thread: Thread) => setTagDialogTarget({ mode: "single", thread }),
    [setTagDialogTarget],
  );

  const openBulkTagDialog = useCallback(() => {
    if (selectedThreads.length === 0) return;
    setTagDialogTarget({ mode: "bulk", threads: selectedThreads });
  }, [selectedThreads, setTagDialogTarget]);

  const handleSaveSingleTags = useCallback(
    async (threadId: string, tags: string[]): Promise<boolean> =>
      (await updateWorkspaceThreadTags(threadId, tags)) !== null,
    [],
  );

  const handleSaveBulkTags = useCallback(
    async (
      threadIds: string[],
      addTags: string[],
      removeTags: string[],
    ): Promise<boolean> => {
      const result = await batchUpdateWorkspaceThreadTags(
        threadIds,
        addTags,
        removeTags,
      );
      if (result) {
        exitSelectionMode();
        return true;
      }
      return false;
    },
    [exitSelectionMode],
  );

  const openBulkDeleteDialog = useCallback(() => {
    if (selectedThreadIds.size === 0) return;
    const ids = [...selectedThreadIds];
    setPendingBatchDelete({
      title: t("sidebar.bulkDeleteTargetTitle", { count: ids.length }),
      threadIds: ids,
      mode: "active",
    });
  }, [selectedThreadIds, setPendingBatchDelete, t]);

  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]): Promise<boolean> => {
      const result = await batchDeleteWorkspaceThreads(threadIds);
      if (result) {
        exitSelectionMode();
        return true;
      }
      return false;
    },
    [exitSelectionMode],
  );

  return {
    bulkBusy,
    handleBulkArchiveSelected,
    openSingleTagDialog,
    openBulkTagDialog,
    handleSaveSingleTags,
    handleSaveBulkTags,
    openBulkDeleteDialog,
    handleConfirmBatchDelete,
  };
}

export function useSidebarBulkControls(params: {
  groups: readonly SidebarWorkspaceGroupData[];
  unmatchedThreads?: readonly Thread[];
  threads: readonly Thread[];
  collapsedIds: Readonly<Record<string, boolean | undefined>>;
  hasBlockingModalOpen: boolean;
}) {
  const {
    groups,
    unmatchedThreads = EMPTY_THREADS,
    threads,
    collapsedIds,
    hasBlockingModalOpen,
  } = params;
  const [tagDialogTarget, setTagDialogTarget] =
    useState<ThreadTagDialogTarget | null>(null);
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  const filters = useSidebarFilterState(
    groups,
    unmatchedThreads,
    threads,
    collapsedIds,
  );
  const selection = useSidebarSelectionState(
    filters.orderedVisibleIds,
    hasBlockingModalOpen ||
      tagDialogTarget !== null ||
      pendingBatchDelete !== null,
  );
  const actions = useSidebarBulkActions({
    threads,
    selectedThreadIds: selection.selectedThreadIds,
    exitSelectionMode: selection.exitSelectionMode,
    setTagDialogTarget,
    setPendingBatchDelete,
  });

  return {
    ...filters,
    ...selection,
    ...actions,
    tagDialogTarget,
    setTagDialogTarget,
    pendingBatchDelete,
    setPendingBatchDelete,
  };
}
