/**
 * Encapsulates sidebar status/tag filtering, multi-select mode (including Shift-range
 * selection and Escape exit), and bulk archive/tag/delete orchestration.
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BatchDeleteTarget } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import { archiveThreadsWithUndoToast } from "@/features/shell/thread-menu";
import {
  deleteWorkspaceThreads,
  updateThreadsTagsInList,
} from "@/features/workspace/workspaceThreadBulkCommands";
import { groupThreadsByWorkspace } from "@/features/workspace/workspaceUtils";
import { resolveThreadLiveStatus, useThreadActivityStore } from "@/state";
import {
  applySelectionToggle,
  collectActiveTagCounts,
  type SidebarStatusFilter,
  threadMatchesStatusFilter,
  threadMatchesTagFilter,
} from "./sidebarFilterUtils";

// Manages sidebar status/tag filter state and computes filtered workspace groups.
function useSidebarFilterState(
  workspaces: readonly Workspace[],
  threads: readonly Thread[],
) {
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [selectedTagKeys, setSelectedTagKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const runningThreadIds = useThreadActivityStore(
    (state) => state.runningThreadIds,
  );
  const pendingApprovalThreadIds = useThreadActivityStore(
    (state) => state.pendingApprovalThreadIds,
  );
  const pendingSideChatApprovalByThreadId = useThreadActivityStore(
    (state) => state.pendingSideChatApprovalByThreadId,
  );
  const unreadOutcomeByThreadId = useThreadActivityStore(
    (state) => state.unreadOutcomeByThreadId,
  );

  const tagCounts = useMemo(() => collectActiveTagCounts(threads), [threads]);
  const hasActiveFilter = statusFilter !== "all" || selectedTagKeys.size > 0;

  useEffect(() => {
    if (selectedTagKeys.size === 0) return;
    const validKeys = new Set(tagCounts.map((item) => item.key));
    const next = new Set(
      [...selectedTagKeys].filter((key) => validKeys.has(key)),
    );
    if (next.size !== selectedTagKeys.size) setSelectedTagKeys(next);
  }, [selectedTagKeys, tagCounts]);

  const grouped = useMemo(() => {
    const snapshot = {
      runningThreadIds,
      pendingApprovalThreadIds,
      pendingSideChatApprovalByThreadId,
      unreadOutcomeByThreadId,
    };
    return groupThreadsByWorkspace(workspaces, threads, "", {
      hasActiveFilter,
      threadPredicate: hasActiveFilter
        ? (thread) => {
            const liveStatus = resolveThreadLiveStatus(snapshot, thread.id);
            return (
              threadMatchesStatusFilter(thread, statusFilter, liveStatus) &&
              threadMatchesTagFilter(thread, selectedTagKeys)
            );
          }
        : undefined,
    });
  }, [
    hasActiveFilter,
    pendingApprovalThreadIds,
    pendingSideChatApprovalByThreadId,
    runningThreadIds,
    selectedTagKeys,
    statusFilter,
    threads,
    unreadOutcomeByThreadId,
    workspaces,
  ]);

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
    toggleTagFilter,
    clearFilters,
    tagCounts,
    hasActiveFilter,
    grouped,
  };
}

// Manages sidebar multi-select checkboxes, Shift-range toggling, and Escape dismissal.
function useSidebarSelectionState(
  visibleThreadIds: readonly string[],
  blockEscape: boolean,
) {
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(
    () => new Set(),
  );
  const anchorThreadIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectionMode || selectedThreadIds.size === 0) return;
    const visibleSet = new Set(visibleThreadIds);
    const next = new Set(
      [...selectedThreadIds].filter((id) => visibleSet.has(id)),
    );
    if (next.size !== selectedThreadIds.size) setSelectedThreadIds(next);
  }, [selectedThreadIds, selectionMode, visibleThreadIds]);

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setSelectedThreadIds(new Set());
    anchorThreadIdRef.current = null;
  }, []);

  useEffect(() => {
    if (!selectionMode || blockEscape) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") exitSelectionMode();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [blockEscape, exitSelectionMode, selectionMode]);

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode((prev) => {
      if (prev) {
        setSelectedThreadIds(new Set());
        anchorThreadIdRef.current = null;
      }
      return !prev;
    });
  }, []);

  const handleToggleMultiSelectThread = useCallback(
    (thread: Thread, shiftKey: boolean) => {
      setSelectedThreadIds((prev) => {
        const { nextSelected, nextAnchorId } = applySelectionToggle({
          orderedIds: visibleThreadIds,
          current: prev,
          anchorId: anchorThreadIdRef.current,
          targetId: thread.id,
          shiftKey,
        });
        anchorThreadIdRef.current = nextAnchorId;
        return nextSelected;
      });
    },
    [visibleThreadIds],
  );

  const allVisibleSelected =
    visibleThreadIds.length > 0 &&
    visibleThreadIds.every((id) => selectedThreadIds.has(id));
  const someVisibleSelected =
    !allVisibleSelected &&
    visibleThreadIds.some((id) => selectedThreadIds.has(id));

  const handleToggleSelectAll = useCallback(() => {
    if (allVisibleSelected) {
      setSelectedThreadIds(new Set());
      anchorThreadIdRef.current = null;
      return;
    }
    setSelectedThreadIds(new Set(visibleThreadIds));
    anchorThreadIdRef.current =
      visibleThreadIds[visibleThreadIds.length - 1] ?? null;
  }, [allVisibleSelected, visibleThreadIds]);

  return {
    selectionMode,
    toggleSelectionMode,
    exitSelectionMode,
    selectedThreadIds,
    allVisibleSelected,
    someVisibleSelected,
    handleToggleMultiSelectThread,
    handleToggleSelectAll,
  };
}

// Composes sidebar filters, multi-select state, and bulk archive/tag/delete handlers.
export function useSidebarFiltersAndSelection(params: {
  workspaces: readonly Workspace[];
  threads: readonly Thread[];
}) {
  const { workspaces, threads } = params;
  const { t } = useTranslation();
  const [bulkBusy, setBulkBusy] = useState(false);
  const [tagEditorThreads, setTagEditorThreads] = useState<Thread[]>([]);
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  const filterState = useSidebarFilterState(workspaces, threads);
  const visibleThreadIds = useMemo(
    () => [
      ...filterState.grouped.groups.flatMap((group) =>
        group.threads.map((thread) => thread.id),
      ),
      ...filterState.grouped.unmatchedThreads.map((thread) => thread.id),
    ],
    [filterState.grouped.groups, filterState.grouped.unmatchedThreads],
  );
  const selectionState = useSidebarSelectionState(
    visibleThreadIds,
    tagEditorThreads.length > 0 || pendingBatchDelete !== null,
  );
  const { selectedThreadIds, exitSelectionMode } = selectionState;

  const handleArchiveSelected = useCallback(async () => {
    const ids = [...selectedThreadIds];
    if (ids.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const result = await archiveThreadsWithUndoToast(ids);
      if (result && result.archivedThreadIds.length > 0) exitSelectionMode();
    } finally {
      setBulkBusy(false);
    }
  }, [bulkBusy, exitSelectionMode, selectedThreadIds]);

  const handleOpenBulkTagEditor = useCallback(() => {
    const targets = threads.filter((item) => selectedThreadIds.has(item.id));
    if (targets.length > 0) setTagEditorThreads(targets);
  }, [selectedThreadIds, threads]);

  const handleOpenSingleTagEditor = useCallback((thread: Thread) => {
    setTagEditorThreads([thread]);
  }, []);

  const handleSubmitTagUpdate = useCallback(
    async (input: {
      threadIds: string[];
      addTags: string[];
      removeTags: string[];
    }) => (await updateThreadsTagsInList(input)) !== null,
    [],
  );

  const handleRequestBulkDelete = useCallback(() => {
    const ids = [...selectedThreadIds];
    if (ids.length === 0) return;
    setPendingBatchDelete({
      title: t("sidebar.bulkDeleteTargetTitle", { count: ids.length }),
      threadIds: ids,
      scope: "selected",
    });
  }, [selectedThreadIds, t]);

  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]) => {
      const result = await deleteWorkspaceThreads(threadIds);
      if (result) {
        exitSelectionMode();
        return true;
      }
      return false;
    },
    [exitSelectionMode],
  );

  return {
    ...filterState,
    ...selectionState,
    visibleThreadIds,
    bulkBusy,
    handleArchiveSelected,
    handleOpenBulkTagEditor,
    handleOpenSingleTagEditor,
    tagEditorThreads,
    closeTagEditor: () => setTagEditorThreads([]),
    handleSubmitTagUpdate,
    pendingBatchDelete,
    closeBatchDelete: () => setPendingBatchDelete(null),
    handleRequestBulkDelete,
    handleConfirmBatchDelete,
  };
}
