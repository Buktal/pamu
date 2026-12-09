/**
 * Settings -> Archive Management section.
 * Provides keyword search, updated/created sort, workspace filtering, collapsible workspace groups,
 * read-only thread opening, single/group restore, and impact-confirmed single/batch permanent deletion.
 */

import type {
  ArchivedThreadSort,
  DeleteThreadOptions,
  Thread,
} from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Search, Trash2, X } from "lucide-react";
import {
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
import { StatusAlert } from "@/components/StatusAlert";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
  ThreadDeleteDialog,
} from "@/features/shell/sidebar";
import { useUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  restoreWorkspaceThread,
  useArchivedThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspaces";
import type { TranslationKey } from "@/i18n";
import { useNavigationStore } from "@/state";
import { ArchiveGroupCard } from "./ArchiveGroupCard";
import {
  type ArchiveWorkspaceGroup,
  buildArchiveWorkspaceOptions,
  groupArchivedThreadsByWorkspace,
  resolveArchiveWorkspaceFilter,
} from "./archiveUtils";

interface ArchiveManagementSectionProps {
  /** Optional slot above the archived sessions header (reserved for the storage quota card). */
  headerSlot?: ReactNode;
}

const SORT_OPTIONS: readonly {
  value: ArchivedThreadSort;
  labelKey: TranslationKey;
}[] = [
  { value: "updatedAt", labelKey: "archive.sortUpdated" },
  { value: "createdAt", labelKey: "archive.sortCreated" },
];

// Renders the Archive Management panel inside SettingsView.
export function ArchiveManagementSection({
  headerSlot,
}: ArchiveManagementSectionProps) {
  const { t, i18n } = useTranslation();
  const sortLabelId = useId();
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const selectThread = useNavigationStore((state) => state.selectThread);
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );

  const { workspaces } = useWorkspacesQuery();
  const { archivedThreads: allArchivedThreads } = useArchivedThreadsQuery();

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ArchivedThreadSort>("updatedAt");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("all");
  const [busyRestoringGroup, setBusyRestoringGroup] = useState(false);
  const [pendingSingleDelete, setPendingSingleDelete] = useState<Thread | null>(
    null,
  );
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  const normalizedQuery = query.trim();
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

  const filteredQuery = useQuery({
    queryKey: [
      ...ARCHIVED_THREADS_QUERY_KEY,
      { workspaceId: selectedWorkspaceId, query: normalizedQuery, sort },
    ],
    queryFn: () =>
      listArchivedThreads({
        workspaceId: selectedWorkspaceId,
        query: normalizedQuery.length > 0 ? normalizedQuery : null,
        sort,
      }),
    staleTime: 10_000,
  });

  const filteredThreads = filteredQuery.data ?? [];
  const groups = useMemo(
    () => groupArchivedThreadsByWorkspace(workspaces, filteredThreads, sort),
    [filteredThreads, sort, workspaces],
  );

  const isFiltered = normalizedQuery.length > 0 || selectedWorkspaceId !== null;
  const activeSortOption =
    SORT_OPTIONS.find((item) => item.value === sort) ?? SORT_OPTIONS[0];
  const selectedWorkspaceOption = workspaceOptions.find(
    (option) => option.id === effectiveWorkspaceFilter,
  );

  // Opens an archived thread directly in the main workspace canvas, guarding cross-workspace switches with unsaved buffers.
  const handleOpenThread = useCallback(
    (thread: Thread) => {
      requestWorkspaceSwitch({
        fromWorkspaceId: activeWorkspaceId,
        toWorkspaceId: thread.workspaceId,
        onProceed: () => selectThread(thread.id, thread.workspaceId),
      });
    },
    [activeWorkspaceId, requestWorkspaceSwitch, selectThread],
  );

  // Restores one archived thread back into its workspace's active list.
  const handleRestoreThread = useCallback(async (thread: Thread) => {
    await restoreWorkspaceThread(thread.id);
  }, []);

  // Restores every archived thread belonging to one workspace group.
  const handleRestoreGroup = useCallback(async (groupThreads: Thread[]) => {
    setBusyRestoringGroup(true);
    try {
      for (const thread of groupThreads) {
        await restoreWorkspaceThread(thread.id);
      }
    } finally {
      setBusyRestoringGroup(false);
    }
  }, []);

  // Executes confirmed permanent deletion of one archived thread.
  const handleConfirmSingleDelete = useCallback(
    async (thread: Thread, options?: DeleteThreadOptions): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread, { options });
      return result !== null;
    },
    [],
  );

  // Executes confirmed permanent batch deletion of archived threads.
  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]): Promise<boolean> => {
      const result = await deleteArchivedWorkspaceThreads(threadIds);
      return result !== null;
    },
    [],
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

  return (
    <div
      data-testid="archive-management"
      className="flex min-w-0 flex-col gap-6"
    >
      <div className="flex flex-col gap-1.5">
        <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
          {t("settings.archiveTitle")}
        </h1>
        <p className="text-ui-sm text-muted-foreground">
          {t("settings.archiveDescription")}
        </p>
      </div>

      {headerSlot}

      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-ui-lg font-medium text-foreground">
            {t("archive.sectionTitle")}
          </h2>

          <Button
            type="button"
            data-testid="archive-delete-all"
            variant="destructive-outline"
            size="sm"
            disabled={
              busyRestoringGroup ||
              filteredQuery.isLoading ||
              filteredThreads.length === 0
            }
            onClick={handleRequestDeleteVisible}
            className="gap-1.5 hover:bg-destructive hover:text-destructive-foreground"
          >
            <Trash2 />
            <span>
              {isFiltered
                ? t("archive.deleteFilteredAction")
                : t("archive.deleteAllAction")}
            </span>
          </Button>
        </div>

        <div
          data-testid="archive-filters"
          className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,13rem)]"
        >
          <AppInputGroup className="h-9 hover:border-border-hover sm:col-span-2 lg:col-span-1">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              type="text"
              data-testid="archive-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("archive.searchPlaceholder")}
              aria-label={t("archive.searchPlaceholder")}
            />
            {query.length > 0 && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("sidebar.clearSearch")}
                  onClick={() => setQuery("")}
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
              className="shrink-0 text-ui-control text-muted-foreground"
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
                    className="h-9 min-w-32 flex-1 justify-between gap-2 bg-surface px-3 font-normal hover:border-border-hover"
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
                className="w-40 rounded-xl p-1.5"
              >
                <DropdownMenuGroup>
                  {SORT_OPTIONS.map((option) => (
                    <AppDropdownMenuItem
                      key={option.value}
                      data-testid={`archive-sort-${option.value}`}
                      onClick={() => setSort(option.value)}
                      className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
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
                  className="h-9 w-full min-w-0 justify-between gap-2 bg-surface px-3 font-normal hover:border-border-hover"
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
              className="w-56 rounded-xl p-1.5"
            >
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  data-testid="archive-workspace-all"
                  onClick={() => setWorkspaceFilter("all")}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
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
                    onClick={() => setWorkspaceFilter(option.id)}
                    className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
                  >
                    <span className="min-w-0 truncate">{option.name}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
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

        {filteredQuery.isError ? (
          <StatusAlert
            tone="destructive"
            description={t("archive.loadFailed")}
            className="items-center rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void filteredQuery.refetch()}
              >
                {t("archive.retry")}
              </Button>
            }
          />
        ) : filteredQuery.isLoading ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 py-10 text-ui-control text-muted-foreground"
          >
            <Spinner className="size-4" />
            <span>{t("archive.loading")}</span>
          </div>
        ) : groups.length === 0 ? (
          <EmptyState
            title={
              allArchivedThreads.length > 0
                ? t("archive.noMatches")
                : t("archive.empty")
            }
            className="rounded-xl border border-border-subtle bg-panel py-12"
          />
        ) : (
          <div className="flex flex-col gap-3">
            {groups.map((group) => (
              <ArchiveGroupCard
                key={group.key}
                group={group}
                sort={sort}
                locale={i18n.language}
                busy={busyRestoringGroup}
                defaultOpen={groups.length === 1 || isFiltered}
                isFiltered={isFiltered}
                onOpenThread={handleOpenThread}
                onRestoreThread={handleRestoreThread}
                onRestoreGroup={handleRestoreGroup}
                onRequestDeleteThread={setPendingSingleDelete}
                onRequestDeleteGroup={handleRequestDeleteGroup}
              />
            ))}
          </div>
        )}
      </div>

      <ThreadDeleteDialog
        thread={pendingSingleDelete}
        onInspectImpact={previewThreadDelete}
        onConfirmDelete={handleConfirmSingleDelete}
        onClose={() => setPendingSingleDelete(null)}
      />

      <BatchThreadDeleteDialog
        target={pendingBatchDelete}
        onInspectImpact={previewBatchThreadDelete}
        onConfirmDelete={handleConfirmBatchDelete}
        onClose={() => setPendingBatchDelete(null)}
      />
    </div>
  );
}
