/**
 * Stateful pagination, filter/sort coordination, concurrency locks, and on-demand batch/group
 * ID resolution hooks for Settings -> Archive Management.
 */
import type { ArchivedThreadSort, Thread } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listArchivedThreadIds } from "@/agent/client";
import type { BatchDeleteTarget } from "@/components/thread-dialogs";
import {
  appToast,
  useArchivedThreadsQuery,
  useNavigationStore,
  useWorkspacesQuery,
} from "@/state";
import type { ArchiveGroupActions } from "./ArchiveGroupCard";
import {
  ARCHIVE_WORKSPACE_FILTER_ALL,
  type ArchiveWorkspaceGroup,
  buildArchiveWorkspaceOptionsFromCounts,
  collectArchiveWorkspaceGroupKeysFromCounts,
  groupArchivedThreadsByWorkspace,
  resolveArchiveWorkspaceFilter,
} from "./archiveUtils";

interface ArchiveActionContext {
  selectedWorkspaceId: string | null;
  normalizedQuery: string;
  sort: ArchivedThreadSort;
  isFiltered: boolean;
  totalCount: number;
  hasMore: boolean;
  loadedThreads: readonly Thread[];
  onRestoreThread?: (threadId: string) => Promise<unknown>;
}

// Manages per-row and per-group restore locks with on-demand ID loading for multi-page groups.
function useArchiveRestoreHandlers(ctx: ArchiveActionContext) {
  const [busyRestoringGroup, setBusyRestoringGroup] = useState(false);
  const busyRestoringGroupRef = useRef(false);
  const [pendingThreadIds, setPendingThreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pendingThreadIdsRef = useRef(new Set<string>());

  const runSingleThreadRestore = useCallback(
    async (threadId: string) => {
      if (!ctx.onRestoreThread || pendingThreadIdsRef.current.has(threadId)) {
        return;
      }
      pendingThreadIdsRef.current.add(threadId);
      setPendingThreadIds(new Set(pendingThreadIdsRef.current));
      try {
        await ctx.onRestoreThread(threadId);
      } finally {
        pendingThreadIdsRef.current.delete(threadId);
        setPendingThreadIds(new Set(pendingThreadIdsRef.current));
      }
    },
    [ctx.onRestoreThread],
  );

  const handleRestoreThread = useCallback(
    async (thread: Thread) => {
      if (busyRestoringGroupRef.current) return;
      await runSingleThreadRestore(thread.id);
    },
    [runSingleThreadRestore],
  );

  const handleRestoreGroup = useCallback(
    async (group: ArchiveWorkspaceGroup) => {
      if (
        !ctx.onRestoreThread ||
        busyRestoringGroupRef.current ||
        pendingThreadIdsRef.current.size > 0
      ) {
        return;
      }
      busyRestoringGroupRef.current = true;
      setBusyRestoringGroup(true);
      try {
        const threadIds =
          group.threads.length >= group.totalCount
            ? group.threads.map((thread) => thread.id)
            : await listArchivedThreadIds({
                workspaceId: group.workspaceId,
                unassignedExecutionRoot:
                  group.workspaceId === null ? group.workspacePath : null,
                query:
                  ctx.normalizedQuery.length > 0 ? ctx.normalizedQuery : null,
                sort: ctx.sort,
              });
        for (const threadId of threadIds) {
          await runSingleThreadRestore(threadId);
        }
      } catch (err) {
        appToast.errorFromUnknown(err, "errors.restoreThreadFailed");
      } finally {
        busyRestoringGroupRef.current = false;
        setBusyRestoringGroup(false);
      }
    },
    [
      ctx.normalizedQuery,
      ctx.onRestoreThread,
      ctx.sort,
      runSingleThreadRestore,
    ],
  );

  return {
    busyRestoringGroup,
    pendingThreadIds,
    handleRestoreThread,
    handleRestoreGroup,
  };
}

// Manages single and batch delete dialog targets with on-demand ID loading across unloaded pages.
function useArchiveDeleteHandlers(ctx: ArchiveActionContext) {
  const { t } = useTranslation();
  const [busyResolvingIds, setBusyResolvingIds] = useState(false);
  const busyResolvingIdsRef = useRef(false);
  const [pendingSingleDelete, setPendingSingleDelete] = useState<Thread | null>(
    null,
  );
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  const openBatchDeleteWithIds = useCallback(
    async (title: string, resolveIds: () => Promise<string[]>) => {
      if (busyResolvingIdsRef.current) return;
      busyResolvingIdsRef.current = true;
      setBusyResolvingIds(true);
      try {
        const threadIds = await resolveIds();
        if (threadIds.length > 0) {
          setPendingBatchDelete({ title, threadIds });
        }
      } catch (err) {
        appToast.errorFromUnknown(err, "errors.deleteThreadFailed");
      } finally {
        busyResolvingIdsRef.current = false;
        setBusyResolvingIds(false);
      }
    },
    [],
  );

  const handleRequestDeleteGroup = useCallback(
    (group: ArchiveWorkspaceGroup) => {
      const title = t("archive.batchDeleteGroupTarget", {
        name: group.workspaceName,
        count: group.totalCount,
      });
      if (group.threads.length >= group.totalCount) {
        setPendingBatchDelete({
          title,
          threadIds: group.threads.map((thread) => thread.id),
        });
        return;
      }
      void openBatchDeleteWithIds(title, () =>
        listArchivedThreadIds({
          workspaceId: group.workspaceId,
          unassignedExecutionRoot:
            group.workspaceId === null ? group.workspacePath : null,
          query: ctx.normalizedQuery.length > 0 ? ctx.normalizedQuery : null,
          sort: ctx.sort,
        }),
      );
    },
    [ctx.normalizedQuery, ctx.sort, openBatchDeleteWithIds, t],
  );

  const handleRequestBatchDeleteAll = useCallback(() => {
    const title = ctx.isFiltered
      ? t("archive.batchDeleteFilteredTarget", { count: ctx.totalCount })
      : t("archive.batchDeleteAllTarget", { count: ctx.totalCount });
    if (!ctx.hasMore) {
      setPendingBatchDelete({
        title,
        threadIds: ctx.loadedThreads.map((thread) => thread.id),
      });
      return;
    }
    void openBatchDeleteWithIds(title, () =>
      listArchivedThreadIds({
        workspaceId: ctx.selectedWorkspaceId,
        query: ctx.normalizedQuery.length > 0 ? ctx.normalizedQuery : null,
        sort: ctx.sort,
      }),
    );
  }, [
    ctx.hasMore,
    ctx.isFiltered,
    ctx.loadedThreads,
    ctx.normalizedQuery,
    ctx.selectedWorkspaceId,
    ctx.sort,
    ctx.totalCount,
    openBatchDeleteWithIds,
    t,
  ]);

  return {
    busyResolvingIds,
    pendingSingleDelete,
    setPendingSingleDelete,
    pendingBatchDelete,
    setPendingBatchDelete,
    handleRequestDeleteGroup,
    handleRequestBatchDeleteAll,
  };
}

// Manages filter/sort controls and paginated archive queries for Archive Management.
function useArchiveQueryState() {
  const { workspaces } = useWorkspacesQuery();
  const baseArchivedQuery = useArchivedThreadsQuery();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sort, setSort] = useState<ArchivedThreadSort>("updatedAt");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(
    ARCHIVE_WORKSPACE_FILTER_ALL,
  );

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 200);
    return () => clearTimeout(timer);
  }, [query]);

  const normalizedQuery = debouncedQuery.trim();
  const workspaceOptions = useMemo(
    () =>
      buildArchiveWorkspaceOptionsFromCounts(
        workspaces,
        baseArchivedQuery.workspaceCounts,
      ),
    [baseArchivedQuery.workspaceCounts, workspaces],
  );
  const effectiveWorkspaceFilter = resolveArchiveWorkspaceFilter(
    workspaceFilter,
    workspaceOptions,
  );
  useEffect(() => {
    if (workspaceFilter !== effectiveWorkspaceFilter) {
      setWorkspaceFilter(effectiveWorkspaceFilter);
    }
  }, [effectiveWorkspaceFilter, workspaceFilter]);

  const selectedWorkspaceId =
    effectiveWorkspaceFilter === ARCHIVE_WORKSPACE_FILTER_ALL
      ? null
      : effectiveWorkspaceFilter;
  const isFiltered = normalizedQuery.length > 0 || selectedWorkspaceId !== null;
  const isDefaultBaseQuery = !isFiltered && sort === "updatedAt";
  const filteredQuery = useArchivedThreadsQuery({
    workspaceId: selectedWorkspaceId,
    query: normalizedQuery,
    sort,
    enabled: !isDefaultBaseQuery,
    keepPrevious: true,
  });
  const activeQuery = isDefaultBaseQuery ? baseArchivedQuery : filteredQuery;

  return {
    workspaces,
    baseArchivedQuery,
    filteredQuery,
    activeQuery,
    query,
    setQuery,
    setDebouncedQuery,
    normalizedQuery,
    sort,
    setSort,
    effectiveWorkspaceFilter,
    setWorkspaceFilter,
    workspaceOptions,
    selectedWorkspaceId,
    isFiltered,
    isDefaultBaseQuery,
  };
}

function useArchiveGroups(q: ReturnType<typeof useArchiveQueryState>) {
  const { activeQuery, baseArchivedQuery, workspaces, sort } = q;
  const groups = useMemo(
    () =>
      groupArchivedThreadsByWorkspace(
        workspaces,
        activeQuery.archivedThreads,
        sort,
        activeQuery.workspaceCounts,
      ),
    [
      activeQuery.archivedThreads,
      activeQuery.workspaceCounts,
      sort,
      workspaces,
    ],
  );
  const unfilteredGroupKeys = useMemo(
    () =>
      collectArchiveWorkspaceGroupKeysFromCounts(
        workspaces,
        baseArchivedQuery.workspaceCounts,
        baseArchivedQuery.archivedThreads,
      ),
    [
      baseArchivedQuery.archivedThreads,
      baseArchivedQuery.workspaceCounts,
      workspaces,
    ],
  );
  return { groups, unfilteredGroupKeys };
}

// Combines paginated archive query state with restore/delete action handlers for ArchiveManagementSection.
export function useArchiveManagementState(
  onRestoreThread?: (threadId: string) => Promise<unknown>,
) {
  const selectThread = useNavigationStore((state) => state.selectThread);
  const q = useArchiveQueryState();
  const { activeQuery, baseArchivedQuery, sort } = q;
  const { groups, unfilteredGroupKeys } = useArchiveGroups(q);

  const actionCtx: ArchiveActionContext = {
    selectedWorkspaceId: q.selectedWorkspaceId,
    normalizedQuery: q.normalizedQuery,
    sort,
    isFiltered: q.isFiltered,
    totalCount: activeQuery.totalCount,
    hasMore: activeQuery.hasMore,
    loadedThreads: activeQuery.archivedThreads,
    onRestoreThread,
  };
  const restore = useArchiveRestoreHandlers(actionCtx);
  const del = useArchiveDeleteHandlers(actionCtx);

  const groupActions = useMemo<ArchiveGroupActions>(
    () => ({
      onOpenThread: (thread) => selectThread(thread.id, thread.workspaceId),
      onRestoreThread: restore.handleRestoreThread,
      onRestoreGroup: restore.handleRestoreGroup,
      onRequestDeleteThread: del.setPendingSingleDelete,
      onRequestDeleteGroup: del.handleRequestDeleteGroup,
    }),
    [
      del.handleRequestDeleteGroup,
      del.setPendingSingleDelete,
      restore.handleRestoreGroup,
      restore.handleRestoreThread,
      selectThread,
    ],
  );

  const busy = restore.busyRestoringGroup || del.busyResolvingIds;
  const hasAnyArchived = baseArchivedQuery.totalCount > 0;
  const resultsStatus: "error" | "loading" | "ready" = activeQuery.isError
    ? "error"
    : activeQuery.isLoading
      ? "loading"
      : "ready";
  const isBatchDeleteDisabled =
    busy ||
    restore.pendingThreadIds.size > 0 ||
    activeQuery.isLoading ||
    activeQuery.isError ||
    (!q.isDefaultBaseQuery && q.filteredQuery.isPlaceholderData) ||
    q.query.trim() !== q.normalizedQuery ||
    activeQuery.totalCount === 0;

  return {
    query: q.query,
    setQuery: q.setQuery,
    sort,
    setSort: q.setSort,
    effectiveWorkspaceFilter: q.effectiveWorkspaceFilter,
    setWorkspaceFilter: q.setWorkspaceFilter,
    workspaceOptions: q.workspaceOptions,
    isFiltered: q.isFiltered,
    hasAnyArchived,
    showControls: hasAnyArchived || q.isFiltered,
    resultsStatus,
    groups,
    unfilteredGroupKeys,
    totalCount: activeQuery.totalCount,
    loadedCount: activeQuery.archivedThreads.length,
    hasMore: activeQuery.hasMore,
    isFetchingNextPage: activeQuery.isFetchingNextPage,
    onLoadMore: () => void activeQuery.fetchNextPage(),
    onRetry: () => void activeQuery.refetch(),
    onClearFilters: () => {
      q.setQuery("");
      q.setDebouncedQuery("");
      q.setWorkspaceFilter(ARCHIVE_WORKSPACE_FILTER_ALL);
    },
    busy,
    pendingThreadIds: restore.pendingThreadIds,
    isBatchDeleteDisabled,
    groupActions,
    handleRequestBatchDeleteAll: del.handleRequestBatchDeleteAll,
    pendingSingleDelete: del.pendingSingleDelete,
    setPendingSingleDelete: del.setPendingSingleDelete,
    pendingBatchDelete: del.pendingBatchDelete,
    setPendingBatchDelete: del.setPendingBatchDelete,
  };
}
