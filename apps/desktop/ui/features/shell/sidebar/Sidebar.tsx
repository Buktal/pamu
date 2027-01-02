/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable search, workspace/thread tree, delete modal, and compact footer.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  HostPlatform,
  ShortcutBindingOverride,
  Thread,
  ThreadExportFormat,
  Workspace,
  WorkspaceRemovePreview,
} from "@pamu/contracts";
import { Clock, MessageCirclePlus, Search } from "lucide-react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  previewBatchThreadDelete,
  previewThreadDelete,
  previewWorkspaceRemove,
} from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import { Button } from "@/components/Button";
import { ScrollFadeViewport } from "@/components/motion";
import {
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  ShellSidebarFooter,
  ShellSidebarHeader,
} from "@/components/shell-chrome";
import type { BatchDeleteTarget } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import { useProviderInstances } from "@/features/providers/status";
import { useScheduledTasksSubscription } from "@/features/schedules";
import {
  archiveThreadWithUndoToast,
  resolveActiveLogFilePath,
} from "@/features/shell/thread-menu";
import { BrandSidebarToggleButton } from "@/features/shell/titlebar/TitleBar";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { useThreadExport } from "@/features/threads/export";
import { executeForkThread } from "@/features/threads/fork";
import {
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import {
  deleteWorkspaceThread,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { SidebarBulkActionBar } from "./SidebarBulkActionBar";
import {
  SidebarFilterEmptyState,
  SidebarFilterStrip,
} from "./SidebarFilterStrip";
import {
  SidebarLoadingSkeleton,
  SidebarQueryErrorAlert,
} from "./SidebarQueryStates";
import { SidebarWorkspaceList } from "./SidebarWorkspaceList";
import { ThreadTagEditorDialog } from "./ThreadTagEditorDialog";
import { useSidebarFiltersAndSelection } from "./useSidebarFiltersAndSelection";

const BatchThreadDeleteDialog = lazy(() =>
  import("@/components/thread-dialogs/BatchThreadDeleteDialog").then((m) => ({
    default: m.BatchThreadDeleteDialog,
  })),
);
const ThreadDeleteDialog = lazy(() =>
  import("@/components/thread-dialogs/ThreadDeleteDialog").then((m) => ({
    default: m.ThreadDeleteDialog,
  })),
);
const WorkspaceRemoveDialog = lazy(() =>
  import("@/features/workspace/WorkspaceRemoveDialog").then((m) => ({
    default: m.WorkspaceRemoveDialog,
  })),
);

// Renders the primary New Thread and Scheduled tasks action rows at the top of the sidebar.
function SidebarPrimaryActions({
  newThreadShortcut,
  schedulesActive,
  onStartNewThread,
  onOpenSchedules,
}: {
  newThreadShortcut: string;
  schedulesActive: boolean;
  onStartNewThread: () => void;
  onOpenSchedules: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1 py-3 pr-1.5 pl-2.5">
      <Button
        type="button"
        variant="ghost"
        onClick={onStartNewThread}
        className="h-8 w-full min-w-0 justify-between rounded-lg px-2.5 text-base font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      >
        <span className="flex min-w-0 items-center gap-2">
          <MessageCirclePlus className="size-4 shrink-0 text-sidebar-foreground" />
          <span className="truncate">{t("sidebar.newThread")}</span>
        </span>
        <span className="font-sans text-xs font-normal text-subtle-foreground">
          {newThreadShortcut}
        </span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        data-testid="sidebar-schedules-button"
        aria-current={schedulesActive ? "page" : undefined}
        onClick={onOpenSchedules}
        className={
          schedulesActive
            ? "h-8 w-full min-w-0 justify-start rounded-lg bg-sidebar-accent px-2.5 text-base font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            : "h-8 w-full min-w-0 justify-start rounded-lg px-2.5 text-base font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          <Clock className="size-4 shrink-0 text-sidebar-foreground" />
          <span className="truncate">{t("sidebar.schedules")}</span>
        </span>
      </Button>
    </div>
  );
}

// Renders the workspace section heading with the multi-select toggle and command palette search trigger.
function SidebarThreadListHeader({
  searchDialogOpen,
  searchShortcut,
  isMac,
  selectionMode,
  hasSelectableThreads,
  onToggleSelectionMode,
  onOpenSearch,
}: {
  searchDialogOpen: boolean;
  searchShortcut: string;
  isMac: boolean;
  selectionMode: boolean;
  hasSelectableThreads: boolean;
  onToggleSelectionMode: () => void;
  onOpenSearch: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 pr-1.5 pb-1.5 pl-2.5">
      <span className="min-w-0 flex-1 truncate px-2.5 text-sm font-medium text-muted-foreground">
        {t("sidebar.projectsGroup")}
      </span>
      {(hasSelectableThreads || selectionMode) && (
        <Button
          type="button"
          variant={selectionMode ? "secondary" : "ghost"}
          size="xs"
          data-testid="sidebar-select-mode-toggle"
          aria-pressed={selectionMode}
          onClick={onToggleSelectionMode}
          className="h-6 shrink-0 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          {selectionMode
            ? t("sidebar.selectModeDone")
            : t("sidebar.selectModeToggle")}
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="sidebar-search-trigger"
              aria-label={t("sidebar.searchToggle")}
              aria-expanded={searchDialogOpen}
              onClick={onOpenSearch}
              className="shrink-0 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            />
          }
        >
          <Search className="size-3.5" />
        </TooltipTrigger>
        <AppTooltipContent side="top">
          <ShortcutTooltipContent
            label={t("sidebar.searchToggle")}
            shortcut={searchShortcut}
            isMac={isMac}
          />
        </AppTooltipContent>
      </Tooltip>
    </div>
  );
}

// Renders the Help dropdown trigger styled for the bottom sidebar footer rail.
function SidebarFooterHelpMenu() {
  return (
    <TitleBarHelpMenu
      side="top"
      triggerSize="icon-lg"
      triggerClassName="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      testId="sidebar-help-menu-trigger"
    />
  );
}

// Renders the quiet empty workspace notice inside the sidebar scroll viewport.
function SidebarEmptyWorkspaces() {
  const { t } = useTranslation();
  return (
    <div className="py-2 pr-4 pl-5 text-sm text-subtle-foreground">
      {t("sidebar.emptyTitle")}
    </div>
  );
}

// Renders the scrollable workspace viewport, separating loading, error/retry, empty, and populated states.
function SidebarScrollBody({
  hasGroups,
  hasActiveFilter,
  workspacesLoading,
  threadsLoading,
  workspacesError,
  threadsError,
  onClearFilters,
  onRetryWorkspaces,
  onRetryThreads,
  workspaceList,
}: {
  hasGroups: boolean;
  hasActiveFilter: boolean;
  workspacesLoading: boolean;
  threadsLoading: boolean;
  workspacesError: boolean;
  threadsError: boolean;
  onClearFilters: () => void;
  onRetryWorkspaces: () => void;
  onRetryThreads: () => void;
  workspaceList: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <ScrollFadeViewport hideScrollbar className="flex min-h-0 flex-1 flex-col">
      {!hasGroups ? (
        workspacesError ? (
          <SidebarQueryErrorAlert
            testId="sidebar-workspaces-error"
            description={t("sidebar.workspacesLoadFailed")}
            onRetry={onRetryWorkspaces}
          />
        ) : workspacesLoading || threadsLoading ? (
          <SidebarLoadingSkeleton />
        ) : hasActiveFilter ? (
          <SidebarFilterEmptyState onClearFilters={onClearFilters} />
        ) : (
          <SidebarEmptyWorkspaces />
        )
      ) : (
        <>
          {threadsError ? (
            <SidebarQueryErrorAlert
              testId="sidebar-threads-error"
              description={t("sidebar.threadsLoadFailed")}
              className="mb-2"
              onRetry={onRetryThreads}
            />
          ) : null}
          {workspaceList}
        </>
      )}
    </ScrollFadeViewport>
  );
}

// Renders the lazy-loaded delete and workspace-removal confirmation modals for the sidebar.
function SidebarDialogs({
  pendingDeleteThread,
  pendingBatchDelete,
  pendingRemoveWorkspace,
  onConfirmDeleteThread,
  onConfirmBatchDelete,
  onConfirmRemoveWorkspace,
  onCloseDeleteThread,
  onCloseBatchDelete,
  onCloseRemoveWorkspace,
}: {
  pendingDeleteThread: Thread | null;
  pendingBatchDelete: BatchDeleteTarget | null;
  pendingRemoveWorkspace: {
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null;
  onConfirmDeleteThread: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onConfirmBatchDelete: (threadIds: string[]) => Promise<boolean>;
  onConfirmRemoveWorkspace: (workspace: Workspace) => Promise<boolean>;
  onCloseDeleteThread: () => void;
  onCloseBatchDelete: () => void;
  onCloseRemoveWorkspace: () => void;
}) {
  return (
    <Suspense fallback={null}>
      {pendingDeleteThread !== null && (
        <ThreadDeleteDialog
          thread={pendingDeleteThread}
          onInspectImpact={previewThreadDelete}
          onConfirmDelete={onConfirmDeleteThread}
          onClose={onCloseDeleteThread}
        />
      )}
      {pendingBatchDelete !== null && (
        <BatchThreadDeleteDialog
          target={pendingBatchDelete}
          onInspectImpact={previewBatchThreadDelete}
          onConfirmDelete={onConfirmBatchDelete}
          onClose={onCloseBatchDelete}
        />
      )}
      {pendingRemoveWorkspace !== null && (
        <WorkspaceRemoveDialog
          workspace={pendingRemoveWorkspace.workspace}
          preview={pendingRemoveWorkspace.preview}
          onConfirm={onConfirmRemoveWorkspace}
          onClose={onCloseRemoveWorkspace}
        />
      )}
    </Suspense>
  );
}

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

// Formats the platform-aware keyboard shortcut labels displayed across sidebar controls.
function formatSidebarShortcuts(
  platform: HostPlatform,
  overrides: Readonly<Record<string, ShortcutBindingOverride | undefined>>,
) {
  return {
    sidebarToggleShortcut: formatShortcutLabel(
      getShortcutSpec("toggle-sidebar"),
      platform,
      overrides,
    ),
    newThreadShortcut: formatShortcutLabel(
      getShortcutSpec("new-thread"),
      platform,
      overrides,
    ),
    searchShortcut: formatShortcutLabel(
      getShortcutSpec("search-threads"),
      platform,
      overrides,
    ),
  };
}

// Bundles single-thread and workspace mutation callbacks for the sidebar tree.
function useSidebarRowMutations(
  startNewThread: (workspaceId?: string) => void,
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
    async (workspace: Workspace): Promise<boolean> =>
      removeWorkspaceFromList(workspace.id),
    [],
  );

  const toggleWorkspaceCollapsed = useCallback((workspaceId: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [workspaceId]: !prev[workspaceId],
    }));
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

// Left navigation rail shown in workspace mode across light and dark themes.
export function Sidebar({
  showHeaderToggle = true,
}: {
  showHeaderToggle?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const platform = hostInfo.platform;
  const logFilePath = resolveActiveLogFilePath(hostInfo.logDir);
  const { exportingThreadId, runExport } = useThreadExport();
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const openSchedules = useNavigationStore((state) => state.openSchedules);
  const selectThread = useNavigationStore((state) => state.selectThread);
  const startNewThread = useNavigationStore((state) => state.startNewThread);
  const commandPaletteOpen = useDialogStore(
    (state) => state.commandPaletteOpen,
  );
  const setCommandPaletteOpen = useDialogStore(
    (state) => state.setCommandPaletteOpen,
  );
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);
  const theme = useSettingsStore((state) => state.settings.theme);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const setTheme = useSettingsStore((state) => state.setTheme);

  const { instances } = useProviderInstances();
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const {
    workspaces,
    isLoading: workspacesLoading,
    isError: workspacesError,
    refetch: refetchWorkspaces,
  } = useWorkspacesQuery();
  const {
    threads,
    isLoading: threadsLoading,
    isError: threadsError,
    refetch: refetchThreads,
  } = useThreadsQuery();
  const hostActionsAvailable = isDesktopHost();
  useScheduledTasksSubscription(hostActionsAvailable);

  const isMac = platform === "macos";
  const { sidebarToggleShortcut, newThreadShortcut, searchShortcut } =
    formatSidebarShortcuts(platform, shortcutOverrides);

  const filters = useSidebarFiltersAndSelection({ workspaces, threads });
  const grouped = filters.grouped;
  const mutations = useSidebarRowMutations(startNewThread, runExport);

  return (
    <aside
      aria-label={t("sidebar.threadListHeading")}
      className="flex h-full w-full min-w-0 flex-1 flex-col bg-transparent text-sidebar-foreground select-none"
    >
      <ShellSidebarHeader platform={platform}>
        {showHeaderToggle ? (
          <BrandSidebarToggleButton
            sidebarOpen={sidebarOpen}
            shortcutLabel={sidebarToggleShortcut}
            isMac={isMac}
            onToggle={toggleSidebar}
          />
        ) : (
          <span aria-hidden="true" className="size-7 shrink-0" />
        )}
      </ShellSidebarHeader>

      <SidebarPrimaryActions
        newThreadShortcut={newThreadShortcut}
        schedulesActive={activeView === "schedules"}
        onStartNewThread={() => startNewThread()}
        onOpenSchedules={openSchedules}
      />

      <div
        aria-hidden="true"
        className="mr-2.5 ml-3.5 border-t border-border/50"
      />

      <div className="flex min-h-0 flex-1 flex-col pt-3">
        <SidebarThreadListHeader
          searchDialogOpen={commandPaletteOpen}
          searchShortcut={searchShortcut}
          isMac={isMac}
          selectionMode={filters.selectionMode}
          hasSelectableThreads={filters.visibleThreadIds.length > 0}
          onToggleSelectionMode={filters.toggleSelectionMode}
          onOpenSearch={() => setCommandPaletteOpen(true)}
        />

        {workspaces.length > 0 && (
          <SidebarFilterStrip
            statusFilter={filters.statusFilter}
            selectedTagKeys={filters.selectedTagKeys}
            tagCounts={filters.tagCounts}
            onSelectStatus={filters.setStatusFilter}
            onToggleTag={filters.toggleTagFilter}
          />
        )}

        <SidebarScrollBody
          hasGroups={grouped.groups.length > 0}
          hasActiveFilter={filters.hasActiveFilter}
          workspacesLoading={workspacesLoading}
          threadsLoading={threadsLoading}
          workspacesError={workspacesError}
          threadsError={threadsError}
          onClearFilters={filters.clearFilters}
          onRetryWorkspaces={() => {
            void refetchWorkspaces();
          }}
          onRetryThreads={() => {
            void refetchThreads();
          }}
          workspaceList={
            <SidebarWorkspaceList
              groups={grouped.groups}
              collapsedIds={mutations.collapsedIds}
              showAllThreads={filters.hasActiveFilter}
              selectionMode={filters.selectionMode}
              selectedThreadIds={filters.selectedThreadIds}
              activeWorkspaceId={
                activeView === "home" ? activeWorkspaceId : null
              }
              activeThreadId={activeView === "home" ? activeThreadId : null}
              availableInstanceIds={availableInstanceIds}
              forkingThreadId={mutations.forkingThreadId}
              exportingThreadId={exportingThreadId}
              locale={i18n.language}
              platform={platform}
              logFilePath={logFilePath}
              hostActionsAvailable={hostActionsAvailable}
              onToggleCollapse={mutations.toggleWorkspaceCollapsed}
              onSelectThread={selectThread}
              onToggleMultiSelectThread={filters.handleToggleMultiSelectThread}
              onQuickNewThread={mutations.handleQuickNewThread}
              onReorderWorkspaces={mutations.handleReorderWorkspaces}
              onRequestRemoveWorkspace={mutations.handleRequestRemoveWorkspace}
              onRenameThread={mutations.handleRenameThread}
              onEditThreadTags={filters.handleOpenSingleTagEditor}
              onForkThread={mutations.handleForkThread}
              onTogglePinThread={mutations.handleTogglePinThread}
              onArchiveThread={mutations.handleArchiveThread}
              onExportThread={mutations.handleExportThread}
              onRequestDeleteThread={mutations.setPendingDeleteThread}
            />
          }
        />
      </div>

      {filters.selectionMode && (
        <SidebarBulkActionBar
          selectedCount={filters.selectedThreadIds.size}
          visibleCount={filters.visibleThreadIds.length}
          allVisibleSelected={filters.allVisibleSelected}
          someVisibleSelected={filters.someVisibleSelected}
          busy={filters.bulkBusy}
          onToggleSelectAll={filters.handleToggleSelectAll}
          onArchiveSelected={() => void filters.handleArchiveSelected()}
          onTagSelected={filters.handleOpenBulkTagEditor}
          onDeleteSelected={filters.handleRequestBulkDelete}
          onCancel={filters.exitSelectionMode}
        />
      )}

      <ShellSidebarFooter
        theme={theme}
        onSelectTheme={(nextTheme) => void setTheme(nextTheme)}
        settingsActive={false}
        onOpenSettings={() => setActiveView("settings")}
        leadingSlot={<SidebarFooterHelpMenu />}
      />

      <ThreadTagEditorDialog
        threads={filters.tagEditorThreads}
        availableTags={filters.tagCounts}
        onSubmit={filters.handleSubmitTagUpdate}
        onClose={filters.closeTagEditor}
      />

      <SidebarDialogs
        pendingDeleteThread={mutations.pendingDeleteThread}
        pendingBatchDelete={filters.pendingBatchDelete}
        pendingRemoveWorkspace={mutations.pendingRemoveWorkspace}
        onConfirmDeleteThread={mutations.handleConfirmDeleteThread}
        onConfirmBatchDelete={filters.handleConfirmBatchDelete}
        onConfirmRemoveWorkspace={mutations.handleConfirmRemoveWorkspace}
        onCloseDeleteThread={() => mutations.setPendingDeleteThread(null)}
        onCloseBatchDelete={filters.closeBatchDelete}
        onCloseRemoveWorkspace={() => mutations.setPendingRemoveWorkspace(null)}
      />
    </aside>
  );
}
