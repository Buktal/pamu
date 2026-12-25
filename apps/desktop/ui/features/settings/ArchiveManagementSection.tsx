/**
 * Settings -> Archive Management section.
 * Provides keyword search, updated/created sort, workspace filtering, labeled workspace groups,
 * read-only thread opening, single/group restore, and impact-confirmed single/batch permanent deletion.
 */

import type {
  ArchivedThreadSort,
  DeleteThreadOptions,
  Thread,
} from "@pamu/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Search, Trash2, X } from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  listArchivedThreads,
  previewBatchThreadDelete,
  previewThreadDelete,
} from "@/agent/client";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
  ThreadDeleteDialog,
} from "@/components/thread-dialogs";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { TranslationKey } from "@/i18n";
import {
  archivedThreadsFilteredQueryKey,
  useArchivedThreadsQuery,
  useNavigationStore,
  useWorkspacesQuery,
} from "@/state";
import { ArchiveGroupCard } from "./ArchiveGroupCard";
import {
  type ArchiveWorkspaceGroup,
  buildArchiveWorkspaceOptions,
  groupArchivedThreadsByWorkspace,
  resolveArchiveWorkspaceFilter,
} from "./archiveUtils";

export interface ArchiveManagementSectionProps {
  /** Optional slot rendered above the archived threads header. */
  headerSlot?: ReactNode;
  onRestoreThread?: (threadId: string) => Promise<unknown>;
  onDeleteThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
  renderThreadExtraActions?: (
    thread: Thread,
    options: { busy: boolean },
  ) => ReactNode;
}

const SORT_OPTIONS: readonly {
  value: ArchivedThreadSort;
  labelKey: TranslationKey;
}[] = [
  { value: "updatedAt", labelKey: "archive.sortUpdated" },
  { value: "createdAt", labelKey: "archive.sortCreated" },
];

type ArchiveWorkspaceOptions = ReturnType<typeof buildArchiveWorkspaceOptions>;

/** Workspace groups start expanded when at most this many are listed. */
const ARCHIVE_GROUPS_OPEN_BY_DEFAULT = 3;

interface ArchiveFiltersToolbarProps {
  query: string;
  sort: ArchivedThreadSort;
  effectiveWorkspaceFilter: string;
  workspaceOptions: ArchiveWorkspaceOptions;
  onQueryChange: (value: string) => void;
  onSortChange: (value: ArchivedThreadSort) => void;
  onWorkspaceFilterChange: (value: string) => void;
}

// Renders the search input, sort dropdown, and workspace filter dropdown for Archive Management.
function ArchiveFiltersToolbar({
  query,
  sort,
  effectiveWorkspaceFilter,
  workspaceOptions,
  onQueryChange,
  onSortChange,
  onWorkspaceFilterChange,
}: ArchiveFiltersToolbarProps) {
  const { t } = useTranslation();
  const sortLabelId = useId();
  const activeSortOption =
    SORT_OPTIONS.find((item) => item.value === sort) ?? SORT_OPTIONS[0];
  const selectedWorkspaceOption = workspaceOptions.find(
    (option) => option.id === effectiveWorkspaceFilter,
  );

  return (
    <div
      data-testid="archive-filters"
      className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,13rem)]"
    >
      <AppInputGroup className="h-8 rounded-lg hover:border-border-hover sm:col-span-2 lg:col-span-1">
        <InputGroupAddon align="inline-start">
          <Search className="size-4 text-subtle-foreground" />
        </InputGroupAddon>
        <AppInputGroupInput
          type="text"
          data-testid="archive-search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t("archive.searchPlaceholder")}
          aria-label={t("archive.searchPlaceholder")}
        />
        {query.length > 0 && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label={t("sidebar.clearSearch")}
              onClick={() => onQueryChange("")}
              className="text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <X className="size-3" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </AppInputGroup>

      <div className="flex min-w-0 items-center gap-2">
        <span
          id={sortLabelId}
          className="shrink-0 text-base text-muted-foreground"
        >
          {t("archive.sortLabel")}
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                data-testid="archive-sort"
                aria-labelledby={sortLabelId}
                className="h-8 min-w-32 flex-1 justify-between gap-2 rounded-lg border-input-border bg-input px-3 text-base font-normal hover:border-border-hover"
              />
            }
          >
            <span className="truncate">
              {activeSortOption ? t(activeSortOption.labelKey) : ""}
            </span>
            <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
          </DropdownMenuTrigger>
          <AppDropdownMenuContent
            align="end"
            side="bottom"
            sideOffset={6}
            className="w-40 rounded-lg p-1"
          >
            <DropdownMenuGroup>
              {SORT_OPTIONS.map((option) => (
                <AppDropdownMenuItem
                  key={option.value}
                  data-testid={`archive-sort-${option.value}`}
                  onClick={() => onSortChange(option.value)}
                  className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5"
                >
                  <span>{t(option.labelKey)}</span>
                  {option.value === sort && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )}
                </AppDropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </AppDropdownMenuContent>
        </DropdownMenu>
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="outline"
              data-testid="archive-workspace-filter"
              aria-label={t("archive.workspaceFilterLabel")}
              className="h-8 w-full min-w-0 justify-between gap-2 rounded-lg border-input-border bg-input px-3 text-base font-normal hover:border-border-hover"
            />
          }
        >
          <span className="truncate">
            {selectedWorkspaceOption
              ? selectedWorkspaceOption.name
              : t("archive.allWorkspaces")}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
        </DropdownMenuTrigger>
        <AppDropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={6}
          className="w-56 rounded-lg p-1"
        >
          <DropdownMenuGroup>
            <AppDropdownMenuItem
              data-testid="archive-workspace-all"
              onClick={() => onWorkspaceFilterChange("all")}
              className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5"
            >
              <span>{t("archive.allWorkspaces")}</span>
              {effectiveWorkspaceFilter === "all" && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </AppDropdownMenuItem>
            {workspaceOptions.map((option) => (
              <AppDropdownMenuItem
                key={option.id}
                data-testid={`archive-workspace-option-${option.id}`}
                onClick={() => onWorkspaceFilterChange(option.id)}
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5"
              >
                <span className="min-w-0 truncate">{option.name}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {option.count}
                  </span>
                  {effectiveWorkspaceFilter === option.id && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )}
                </span>
              </AppDropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </AppDropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

// Renders the archive list area: load error with retry, loading spinner, empty state, or workspace groups.
function ArchiveResults({
  status,
  hasAnyArchived,
  groups,
  onRetry,
  ...groupProps
}: {
  status: "error" | "loading" | "ready";
  hasAnyArchived: boolean;
  groups: readonly ArchiveWorkspaceGroup[];
  onRetry: () => void;
} & Omit<
  ComponentProps<typeof ArchiveGroupCard>,
  "group" | "locale" | "defaultOpen"
>) {
  const { t, i18n } = useTranslation();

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
      <EmptyState
        title={hasAnyArchived ? t("archive.noMatches") : t("archive.empty")}
        className="rounded-xl border border-border bg-card py-12"
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {groups.map((group) => (
        <ArchiveGroupCard
          key={group.key}
          group={group}
          locale={i18n.language}
          defaultOpen={groups.length <= ARCHIVE_GROUPS_OPEN_BY_DEFAULT}
          {...groupProps}
        />
      ))}
    </div>
  );
}

// Renders the Archive Management panel inside SettingsView.
export function ArchiveManagementSection({
  headerSlot,
  onRestoreThread,
  onDeleteThread,
  onDeleteArchivedThreads,
  renderThreadExtraActions,
}: ArchiveManagementSectionProps) {
  const { t } = useTranslation();
  const selectThread = useNavigationStore((state) => state.selectThread);

  const { workspaces } = useWorkspacesQuery();
  const { archivedThreads: allArchivedThreads } = useArchivedThreadsQuery();

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sort, setSort] = useState<ArchivedThreadSort>("updatedAt");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("all");
  const [busyRestoringGroup, setBusyRestoringGroup] = useState(false);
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
  // Reset a stale workspace filter automatically when that workspace's last archived thread is restored or deleted.
  useEffect(() => {
    if (workspaceFilter !== effectiveWorkspaceFilter) {
      setWorkspaceFilter(effectiveWorkspaceFilter);
    }
  }, [effectiveWorkspaceFilter, workspaceFilter]);

  const selectedWorkspaceId =
    effectiveWorkspaceFilter === "all" ? null : effectiveWorkspaceFilter;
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

  const filteredThreads = isFiltered
    ? (filteredQuery.data ?? [])
    : allArchivedThreads;
  const groups = useMemo(
    () => groupArchivedThreadsByWorkspace(workspaces, filteredThreads, sort),
    [filteredThreads, sort, workspaces],
  );

  // Restores every archived thread belonging to one workspace group.
  const handleRestoreGroup = useCallback(
    async (groupThreads: Thread[]) => {
      if (!onRestoreThread) return;
      setBusyRestoringGroup(true);
      try {
        for (const thread of groupThreads) {
          await onRestoreThread(thread.id);
        }
      } finally {
        setBusyRestoringGroup(false);
      }
    },
    [onRestoreThread],
  );

  // Opens batch delete confirmation for all currently visible archived threads.
  const handleRequestDeleteVisible = () => {
    if (filteredThreads.length === 0) return;
    setPendingBatchDelete({
      title: isFiltered
        ? t("archive.batchDeleteFilteredTarget", {
            count: filteredThreads.length,
          })
        : t("archive.batchDeleteAllTarget", {
            count: filteredThreads.length,
          }),
      threadIds: filteredThreads.map((thread) => thread.id),
    });
  };

  // Opens batch delete confirmation for every archived thread inside one workspace group.
  const handleRequestDeleteGroup = (group: ArchiveWorkspaceGroup) => {
    setPendingBatchDelete({
      title: t("archive.batchDeleteGroupTarget", {
        name: group.workspaceName,
        count: group.threads.length,
      }),
      threadIds: group.threads.map((thread) => thread.id),
    });
  };

  const showControls = allArchivedThreads.length > 0 || isFiltered;

  return (
    <div
      data-testid="archive-management"
      className="flex min-w-0 flex-col gap-6"
    >
      <SettingsPageHeader
        title={t("settings.archiveTitle")}
        description={t("settings.archiveDescription")}
        actions={
          showControls ? (
            <Button
              type="button"
              data-testid="archive-delete-all"
              variant="destructive-outline"
              size="lg"
              disabled={
                busyRestoringGroup ||
                filteredQuery.isLoading ||
                filteredThreads.length === 0
              }
              onClick={handleRequestDeleteVisible}
            >
              <Trash2 data-icon="inline-start" />
              {isFiltered
                ? t("archive.deleteFilteredAction")
                : t("archive.deleteAllAction")}
            </Button>
          ) : undefined
        }
      />

      {headerSlot}

      <div className="flex flex-col gap-4">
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
          status={
            filteredQuery.isError
              ? "error"
              : filteredQuery.isLoading
                ? "loading"
                : "ready"
          }
          hasAnyArchived={allArchivedThreads.length > 0}
          groups={groups}
          sort={sort}
          busy={busyRestoringGroup}
          isFiltered={isFiltered}
          onRetry={() => void filteredQuery.refetch()}
          onOpenThread={(thread) => selectThread(thread.id, thread.workspaceId)}
          onRestoreThread={async (thread) => {
            await onRestoreThread?.(thread.id);
          }}
          onRestoreGroup={handleRestoreGroup}
          onRequestDeleteThread={setPendingSingleDelete}
          onRequestDeleteGroup={handleRequestDeleteGroup}
          renderThreadExtraActions={renderThreadExtraActions}
        />
      </div>

      <ThreadDeleteDialog
        thread={pendingSingleDelete}
        onInspectImpact={previewThreadDelete}
        onConfirmDelete={async (thread, options) =>
          onDeleteThread ? onDeleteThread(thread, options) : false
        }
        onClose={() => setPendingSingleDelete(null)}
      />

      <BatchThreadDeleteDialog
        target={pendingBatchDelete}
        onInspectImpact={previewBatchThreadDelete}
        onConfirmDelete={async (threadIds) =>
          onDeleteArchivedThreads ? onDeleteArchivedThreads(threadIds) : false
        }
        onClose={() => setPendingBatchDelete(null)}
      />
    </div>
  );
}
