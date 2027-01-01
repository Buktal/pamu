/**
 * Settings -> Archive Management section.
 * Combines the bare page heading, flat auto-archive preferences card, resource header with
 * permanent batch delete, IME-safe filters toolbar, transparent dashed empty state, and
 * lazy-mounting collapsible workspace groups backed by paginated SQLite archive queries.
 */
import type {
  ArchivedThreadSort,
  DeleteThreadOptions,
  Thread,
} from "@pamu/contracts";
import { Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { previewBatchThreadDelete, previewThreadDelete } from "@/agent/client";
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
import { ArchiveFiltersToolbar } from "./ArchiveFiltersToolbar";
import { type ArchiveGroupActions, ArchiveGroupCard } from "./ArchiveGroupCard";
import { AutoArchiveSettingsCard } from "./AutoArchiveSettingsCard";
import {
  type ArchiveWorkspaceGroup,
  createArchiveGroupExpansionState,
  reconcileArchiveGroupExpansionState,
  resolveArchiveGroupExpanded,
  toggleArchiveGroupExpansion,
} from "./archiveUtils";
import { useArchiveManagementState } from "./useArchiveManagementState";

export interface ArchiveManagementSectionProps {
  onRestoreThread?: (threadId: string) => Promise<unknown>;
  onDeleteThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
}

// Renders the archive list area: error alert, loading indicator, dashed empty state, or paginated groups.
function ArchiveResults({
  status,
  hasAnyArchived,
  groups,
  unfilteredGroupKeys,
  totalCount,
  loadedCount,
  hasMore,
  isFetchingNextPage,
  sort,
  busy,
  pendingThreadIds,
  isFiltered,
  actions,
  onLoadMore,
  onRetry,
  onClearFilters,
}: {
  status: "error" | "loading" | "ready";
  hasAnyArchived: boolean;
  groups: readonly ArchiveWorkspaceGroup[];
  unfilteredGroupKeys: ReadonlySet<string>;
  totalCount: number;
  loadedCount: number;
  hasMore: boolean;
  isFetchingNextPage: boolean;
  sort: ArchivedThreadSort;
  busy: boolean;
  pendingThreadIds: ReadonlySet<string>;
  isFiltered: boolean;
  actions: ArchiveGroupActions;
  onLoadMore: () => void;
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

  const singleGroup = groups.length === 1 ? groups[0] : null;
  const singleGroupExpanded = singleGroup
    ? resolveArchiveGroupExpanded(
        reconciledExpansion,
        singleGroup.key,
        unfilteredGroupKeys.size,
        isFiltered,
      )
    : false;
  const singleGroupHandlesLoadMore =
    singleGroup !== null &&
    singleGroupExpanded &&
    singleGroup.totalCount === totalCount &&
    singleGroup.threads.length < singleGroup.totalCount;
  const remainingUnloaded = Math.max(0, totalCount - loadedCount);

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
          canLoadMore={hasMore}
          isFetchingMore={isFetchingNextPage}
          onLoadMore={onLoadMore}
          sort={sort}
          busy={busy}
          pendingThreadIds={pendingThreadIds}
          actions={actions}
        />
      ))}
      {hasMore && !singleGroupHandlesLoadMore && remainingUnloaded > 0 && (
        <div className="bg-card px-4 py-2">
          <Button
            type="button"
            data-testid="archive-load-more-page"
            variant="ghost"
            size="sm"
            disabled={isFetchingNextPage}
            onClick={onLoadMore}
            className="w-full text-muted-foreground hover:text-foreground"
          >
            {isFetchingNextPage ? (
              <AppSpinner data-icon="inline-start" className="size-3.5" />
            ) : null}
            {t("archive.showMore", { count: remainingUnloaded })}
          </Button>
        </div>
      )}
    </SettingsCard>
  );
}

// Renders the archived-thread group heading and permanent batch-delete button.
function ArchiveListHeader({
  showControls,
  totalCount,
  disabled,
  isFiltered,
  onRequestBatchDelete,
}: {
  showControls: boolean;
  totalCount: number;
  disabled: boolean;
  isFiltered: boolean;
  onRequestBatchDelete: () => void;
}): ReactNode {
  const { t } = useTranslation();
  return (
    <SettingsResourceGroupHeader
      title={t("archive.listTitle")}
      count={showControls ? totalCount : undefined}
      actions={
        showControls ? (
          <Button
            type="button"
            data-testid="archive-delete-all"
            variant="destructive-outline"
            size="default"
            disabled={disabled}
            onClick={onRequestBatchDelete}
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
  const state = useArchiveManagementState(onRestoreThread);

  return (
    <div
      data-testid="archive-management"
      className="flex min-w-0 flex-col gap-6"
    >
      <SettingsPageHeader title={t("settings.archiveTitle")} />
      <AutoArchiveSettingsCard />
      <section className="flex min-w-0 flex-col gap-3">
        <ArchiveListHeader
          showControls={state.showControls}
          totalCount={state.totalCount}
          isFiltered={state.isFiltered}
          disabled={state.isBatchDeleteDisabled}
          onRequestBatchDelete={state.handleRequestBatchDeleteAll}
        />
        {state.showControls && (
          <ArchiveFiltersToolbar
            query={state.query}
            sort={state.sort}
            effectiveWorkspaceFilter={state.effectiveWorkspaceFilter}
            workspaceOptions={state.workspaceOptions}
            onQueryChange={state.setQuery}
            onSortChange={state.setSort}
            onWorkspaceFilterChange={state.setWorkspaceFilter}
          />
        )}
        <ArchiveResults
          status={state.resultsStatus}
          hasAnyArchived={state.hasAnyArchived}
          groups={state.groups}
          unfilteredGroupKeys={state.unfilteredGroupKeys}
          totalCount={state.totalCount}
          loadedCount={state.loadedCount}
          hasMore={state.hasMore}
          isFetchingNextPage={state.isFetchingNextPage}
          sort={state.sort}
          busy={state.busy}
          pendingThreadIds={state.pendingThreadIds}
          isFiltered={state.isFiltered}
          actions={state.groupActions}
          onLoadMore={state.onLoadMore}
          onRetry={state.onRetry}
          onClearFilters={state.onClearFilters}
        />
      </section>
      <ArchiveDeleteDialogs
        pendingSingleDelete={state.pendingSingleDelete}
        pendingBatchDelete={state.pendingBatchDelete}
        onDeleteThread={onDeleteThread}
        onDeleteArchivedThreads={onDeleteArchivedThreads}
        onCloseSingle={() => state.setPendingSingleDelete(null)}
        onCloseBatch={() => state.setPendingBatchDelete(null)}
      />
    </div>
  );
}
