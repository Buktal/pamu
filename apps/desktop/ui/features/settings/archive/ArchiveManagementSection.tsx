/**
 * Settings -> Archive Management section.
 * Combines the bare page heading, flat auto-archive preferences card, resource header with
 * permanent batch delete, IME-safe filters toolbar, transparent dashed empty state, and
 * lazy-mounting collapsible workspace groups with per-row restore concurrency locks.
 */
import type {
  ArchivedThreadSort,
  DeleteThreadOptions,
  Thread,
} from "@pamu/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  listArchivedThreads,
  previewBatchThreadDelete,
  previewThreadDelete,
} from "@/agent/client";
import { Button } from "@/components/Button";
import {
  SettingsCard,
  SettingsDashedEmptyState,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
  ThreadDeleteDialog,
} from "@/components/thread-dialogs";
import {
  archivedThreadsFilteredQueryKey,
  useArchivedThreadsQuery,
  useNavigationStore,
  useWorkspacesQuery,
} from "@/state";
import { ArchiveFiltersToolbar } from "./ArchiveFiltersToolbar";
import { type ArchiveGroupActions, ArchiveGroupCard } from "./ArchiveGroupCard";
import { AutoArchiveSettingsCard } from "./AutoArchiveSettingsCard";
import {
  ARCHIVE_WORKSPACE_FILTER_ALL,
  type ArchiveWorkspaceGroup,
  buildArchiveWorkspaceOptions,
  collectArchiveWorkspaceGroupKeys,
  createArchiveGroupExpansionState,
  groupArchivedThreadsByWorkspace,
  reconcileArchiveGroupExpansionState,
  resolveArchiveGroupExpanded,
  resolveArchiveWorkspaceFilter,
  toggleArchiveGroupExpansion,
} from "./archiveUtils";

export interface ArchiveManagementSectionProps {
  onRestoreThread?: (threadId: string) => Promise<unknown>;
  onDeleteThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
}

// Renders the archive list area: error alert, loading indicator, dashed empty state, or groups.
function ArchiveResults({
  status,
  hasAnyArchived,
  groups,
  unfilteredGroupKeys,
  sort,
  busy,
  pendingThreadIds,
  isFiltered,
  actions,
  onRetry,
  onClearFilters,
}: {
  status: "error" | "loading" | "ready";
  hasAnyArchived: boolean;
  groups: readonly ArchiveWorkspaceGroup[];
  unfilteredGroupKeys: ReadonlySet<string>;
  sort: ArchivedThreadSort;
  busy: boolean;
  pendingThreadIds: ReadonlySet<string>;
  isFiltered: boolean;
  actions: ArchiveGroupActions;
  onRetry: () => void;
  onClearFilters: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [expansionState, setExpansionState] = useState(() =>
    createArchiveGroupExpansionState(unfilteredGroupKeys.size, isFiltered),
  );
  const reconciledExpansion = reconcileArchiveGroupExpansionState(
    expansionState,
    unfilteredGroupKeys,
    isFiltered,
  );
  if (reconciledExpansion !== expansionState) {
    setExpansionState(reconciledExpansion);
  }

  if (status === "error") {
    return (
      <StatusAlert
        tone="destructive"
        description={t("archive.loadFailed")}
        className="items-center rounded-xl px-4 py-3"
        action={
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            {t("archive.retry")}
          </Button>
        }
      />
    );
  }
  if (status === "loading") {
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground"
      >
        <AppSpinner className="size-4" />
        <span>{t("archive.loading")}</span>
      </div>
    );
  }
  if (groups.length === 0) {
    return (
      <SettingsDashedEmptyState
        testId="archive-empty-state"
        title={hasAnyArchived ? t("archive.noMatches") : t("archive.empty")}
        description={
          hasAnyArchived
            ? t("archive.noMatchesDescription")
            : t("archive.emptyDescription")
        }
        action={
          hasAnyArchived && isFiltered ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="archive-clear-filters"
              onClick={onClearFilters}
            >
              {t("archive.clearFiltersAction")}
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <SettingsCard testId="archive-groups-card" className="divide-border">
      {groups.map((group) => (
        <ArchiveGroupCard
          key={group.key}
          group={group}
          locale={i18n.language}
          expanded={resolveArchiveGroupExpanded(
            reconciledExpansion,
            group.key,
            unfilteredGroupKeys.size,
            isFiltered,
          )}
          onExpandedChange={(nextOpen) =>
            setExpansionState((prev) =>
              toggleArchiveGroupExpansion(
                reconcileArchiveGroupExpansionState(
                  prev,
                  unfilteredGroupKeys,
                  isFiltered,
                ),
                group.key,
                nextOpen,
                isFiltered,
              ),
            )
          }
          sort={sort}
          busy={busy}
          pendingThreadIds={pendingThreadIds}
          actions={actions}
        />
      ))}
    </SettingsCard>
  );
}

// Renders the archived-thread group heading and permanent batch-delete button.
function ArchiveListHeader({
  showControls,
  threads,
  disabled,
  isFiltered,
  onRequestBatchDelete,
}: {
  showControls: boolean;
  threads: readonly Thread[];
  disabled: boolean;
  isFiltered: boolean;
  onRequestBatchDelete: (target: BatchDeleteTarget) => void;
}): ReactNode {
  const { t } = useTranslation();
  return (
    <SettingsResourceGroupHeader
      title={t("archive.listTitle")}
      count={showControls ? threads.length : undefined}
      actions={
        showControls ? (
          <Button
            type="button"
            data-testid="archive-delete-all"
            variant="destructive-outline"
            size="default"
            disabled={disabled}
            onClick={() =>
              onRequestBatchDelete({
                title: isFiltered
                  ? t("archive.batchDeleteFilteredTarget", {
                      count: threads.length,
                    })
                  : t("archive.batchDeleteAllTarget", {
                      count: threads.length,
                    }),
                threadIds: threads.map((thread) => thread.id),
              })
            }
          >
            <Trash2 data-icon="inline-start" />
            {isFiltered
              ? t("archive.deleteFilteredAction")
              : t("archive.deleteAllAction")}
          </Button>
        ) : undefined
      }
    />
  );
}

// Renders single and batch permanent-delete confirmation dialogs for archived threads.
function ArchiveDeleteDialogs({
  pendingSingleDelete,
  pendingBatchDelete,
  onDeleteThread,
  onDeleteArchivedThreads,
  onCloseSingle,
  onCloseBatch,
}: {
  pendingSingleDelete: Thread | null;
  pendingBatchDelete: BatchDeleteTarget | null;
  onDeleteThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
  onCloseSingle: () => void;
  onCloseBatch: () => void;
}) {
  return (
    <>
      <ThreadDeleteDialog
        thread={pendingSingleDelete}
        onInspectImpact={previewThreadDelete}
        onConfirmDelete={async (thread, options) =>
          onDeleteThread ? onDeleteThread(thread, options) : false
        }
        onClose={onCloseSingle}
      />
      <BatchThreadDeleteDialog
        target={pendingBatchDelete}
        onInspectImpact={previewBatchThreadDelete}
        onConfirmDelete={async (threadIds) =>
          onDeleteArchivedThreads ? onDeleteArchivedThreads(threadIds) : false
        }
        onClose={onCloseBatch}
      />
    </>
  );
}

// Renders the Archive Management panel inside SettingsView.
export function ArchiveManagementSection({
  onRestoreThread,
  onDeleteThread,
  onDeleteArchivedThreads,
}: ArchiveManagementSectionProps) {
  const { t } = useTranslation();
  const selectThread = useNavigationStore((state) => state.selectThread);
  const { workspaces } = useWorkspacesQuery();
  const baseArchivedQuery = useArchivedThreadsQuery();
  const allArchivedThreads = baseArchivedQuery.archivedThreads;

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sort, setSort] = useState<ArchivedThreadSort>("updatedAt");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(
    ARCHIVE_WORKSPACE_FILTER_ALL,
  );
  const [busyRestoringGroup, setBusyRestoringGroup] = useState(false);
  const busyRestoringGroupRef = useRef(false);
  const [pendingThreadIds, setPendingThreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pendingThreadIdsRef = useRef(new Set<string>());
  const [pendingSingleDelete, setPendingSingleDelete] = useState<Thread | null>(
    null,
  );
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 200);
    return () => clearTimeout(timer);
  }, [query]);

  const normalizedQuery = debouncedQuery.trim();
  const workspaceOptions = useMemo(
    () => buildArchiveWorkspaceOptions(workspaces, allArchivedThreads),
    [allArchivedThreads, workspaces],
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
  const filteredQuery = useQuery({
    queryKey: archivedThreadsFilteredQueryKey({
      workspaceId: selectedWorkspaceId,
      query: normalizedQuery,
      sort,
    }),
    queryFn: () =>
      listArchivedThreads({
        workspaceId: selectedWorkspaceId,
        query: normalizedQuery.length > 0 ? normalizedQuery : null,
        sort,
      }),
    enabled: isFiltered,
    staleTime: 10_000,
    placeholderData: keepPreviousData,
  });

  const activeQuery = isFiltered ? filteredQuery : baseArchivedQuery;
  const resultsStatus = activeQuery.isError
    ? "error"
    : activeQuery.isLoading
      ? "loading"
      : "ready";
  const filteredThreads = isFiltered
    ? (filteredQuery.data ?? [])
    : allArchivedThreads;
  const groups = useMemo(
    () => groupArchivedThreadsByWorkspace(workspaces, filteredThreads, sort),
    [filteredThreads, sort, workspaces],
  );
  const unfilteredGroupKeys = useMemo(
    () => collectArchiveWorkspaceGroupKeys(workspaces, allArchivedThreads),
    [allArchivedThreads, workspaces],
  );

  // Tracks a single thread restore under the synchronous per-row ref lock.
  const runSingleThreadRestore = useCallback(
    async (threadId: string) => {
      if (!onRestoreThread || pendingThreadIdsRef.current.has(threadId)) {
        return;
      }
      pendingThreadIdsRef.current.add(threadId);
      setPendingThreadIds(new Set(pendingThreadIdsRef.current));
      try {
        await onRestoreThread(threadId);
      } finally {
        pendingThreadIdsRef.current.delete(threadId);
        setPendingThreadIds(new Set(pendingThreadIdsRef.current));
      }
    },
    [onRestoreThread],
  );

  // Restores one archived thread with a synchronous ref lock preventing double submissions.
  const handleRestoreThread = useCallback(
    async (thread: Thread) => {
      if (busyRestoringGroupRef.current) {
        return;
      }
      await runSingleThreadRestore(thread.id);
    },
    [runSingleThreadRestore],
  );

  // Restores every archived thread belonging to one workspace group under a synchronous lock.
  const handleRestoreGroup = useCallback(
    async (groupThreads: Thread[]) => {
      if (
        !onRestoreThread ||
        busyRestoringGroupRef.current ||
        pendingThreadIdsRef.current.size > 0
      ) {
        return;
      }
      busyRestoringGroupRef.current = true;
      setBusyRestoringGroup(true);
      try {
        for (const thread of groupThreads) {
          await runSingleThreadRestore(thread.id);
        }
      } finally {
        busyRestoringGroupRef.current = false;
        setBusyRestoringGroup(false);
      }
    },
    [onRestoreThread, runSingleThreadRestore],
  );

  const groupActions = useMemo<ArchiveGroupActions>(
    () => ({
      onOpenThread: (thread) => selectThread(thread.id, thread.workspaceId),
      onRestoreThread: handleRestoreThread,
      onRestoreGroup: handleRestoreGroup,
      onRequestDeleteThread: setPendingSingleDelete,
      onRequestDeleteGroup: (group) =>
        setPendingBatchDelete({
          title: t("archive.batchDeleteGroupTarget", {
            name: group.workspaceName,
            count: group.threads.length,
          }),
          threadIds: group.threads.map((thread) => thread.id),
        }),
    }),
    [handleRestoreGroup, handleRestoreThread, selectThread, t],
  );

  const showControls = allArchivedThreads.length > 0 || isFiltered;
  const isSearchDebouncing = query.trim() !== normalizedQuery;
  const isBatchDeleteDisabled =
    busyRestoringGroup ||
    pendingThreadIds.size > 0 ||
    activeQuery.isLoading ||
    activeQuery.isError ||
    (isFiltered && filteredQuery.isPlaceholderData) ||
    isSearchDebouncing ||
    filteredThreads.length === 0;

  return (
    <div
      data-testid="archive-management"
      className="flex min-w-0 flex-col gap-6"
    >
      <SettingsPageHeader title={t("settings.archiveTitle")} />
      <AutoArchiveSettingsCard />
      <section className="flex min-w-0 flex-col gap-3">
        <ArchiveListHeader
          showControls={showControls}
          threads={filteredThreads}
          isFiltered={isFiltered}
          disabled={isBatchDeleteDisabled}
          onRequestBatchDelete={setPendingBatchDelete}
        />
        {showControls && (
          <ArchiveFiltersToolbar
            query={query}
            sort={sort}
            effectiveWorkspaceFilter={effectiveWorkspaceFilter}
            workspaceOptions={workspaceOptions}
            onQueryChange={setQuery}
            onSortChange={setSort}
            onWorkspaceFilterChange={setWorkspaceFilter}
          />
        )}
        <ArchiveResults
          status={resultsStatus}
          hasAnyArchived={allArchivedThreads.length > 0}
          groups={groups}
          unfilteredGroupKeys={unfilteredGroupKeys}
          sort={sort}
          busy={busyRestoringGroup}
          pendingThreadIds={pendingThreadIds}
          isFiltered={isFiltered}
          actions={groupActions}
          onRetry={() => void activeQuery.refetch()}
          onClearFilters={() => {
            setQuery("");
            setDebouncedQuery("");
            setWorkspaceFilter(ARCHIVE_WORKSPACE_FILTER_ALL);
          }}
        />
      </section>
      <ArchiveDeleteDialogs
        pendingSingleDelete={pendingSingleDelete}
        pendingBatchDelete={pendingBatchDelete}
        onDeleteThread={onDeleteThread}
        onDeleteArchivedThreads={onDeleteArchivedThreads}
        onCloseSingle={() => setPendingSingleDelete(null)}
        onCloseBatch={() => setPendingBatchDelete(null)}
      />
    </div>
  );
}
