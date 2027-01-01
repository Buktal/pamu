/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable search, workspace/thread tree, delete modal, and compact footer.
 */

import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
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
import { previewThreadDelete, previewWorkspaceRemove } from "@/agent/client";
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
import { useProviderInstances } from "@/features/providers/status";
import { useScheduledTasksSubscription } from "@/features/schedules";
import {
  archiveThreadWithUndoToast,
  resolveActiveLogFilePath,
} from "@/features/shell/thread-menu";
import { BrandSidebarToggleButton } from "@/features/shell/titlebar/TitleBar";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { useThreadExport } from "@/features/threads/export";
import {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
} from "@/features/threads/fork";
import {
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import {
  deleteWorkspaceThread,
  relocateWorkspaceWithPicker,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import {
  groupThreadsByWorkspace,
  moveWorkspaceByOffset,
} from "@/features/workspace/workspaceUtils";
import { openManagedWorktreesDialog } from "@/features/workspace/worktree-manage/managedWorktreesDialogStore";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  SidebarLoadingSkeleton,
  SidebarQueryErrorAlert,
} from "./SidebarQueryStates";
import { WorkspaceSidebarGroup } from "./WorkspaceSidebarGroup";

// Module-level sensor configs keep DndContext sensor options referentially stable across renders.
const WORKSPACE_MOUSE_SENSOR_OPTIONS = {
  activationConstraint: { distance: 6 },
};
const WORKSPACE_TOUCH_SENSOR_OPTIONS = {
  activationConstraint: { delay: 250, tolerance: 5 },
};
const WORKSPACE_KEYBOARD_SENSOR_OPTIONS = {
  coordinateGetter: sortableKeyboardCoordinates,
};
const WORKSPACE_DRAG_MODIFIERS = [restrictToVerticalAxis];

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

// Renders the workspace section heading with the command palette search trigger and shortcut keycap tooltip.
function SidebarThreadListHeader({
  searchDialogOpen,
  searchShortcut,
  isMac,
  onOpenSearch,
}: {
  searchDialogOpen: boolean;
  searchShortcut: string;
  isMac: boolean;
  onOpenSearch: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 pr-1.5 pb-1.5 pl-2.5">
      <span className="min-w-0 flex-1 truncate px-2.5 text-sm font-medium text-muted-foreground">
        {t("sidebar.projectsGroup")}
      </span>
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

// Finds the owning workspace ID for a thread ID across grouped workspaces, or null when absent.
function findOwningWorkspaceId(
  groups: ReadonlyArray<{ workspace: Workspace; threads: Thread[] }>,
  threadId: string | null,
): string | null {
  if (threadId === null) return null;
  for (const group of groups) {
    if (group.threads.some((thread) => thread.id === threadId)) {
      return group.workspace.id;
    }
  }
  return null;
}

// Triggers the workspace folder relocation picker without returning a Promise to event handlers.
function relocateWorkspaceFromSidebar(workspaceId: string): void {
  void relocateWorkspaceWithPicker(workspaceId);
}

// Renders the scrollable list of workspace groups and their threads inside the sidebar.
export function SidebarWorkspaceList({
  groups,
  collapsedIds,
  activeWorkspaceId,
  activeThreadId,
  availableInstanceIds,
  forkingThreadId,
  exportingThreadId,
  locale,
  platform,
  logFilePath,
  hostActionsAvailable,
  onToggleCollapse,
  onSelectThread,
  onQuickNewThread,
  onReorderWorkspaces,
  onRequestRemoveWorkspace,
  onRenameThread,
  onForkThread,
  onTogglePinThread,
  onArchiveThread,
  onExportThread,
  onRequestDeleteThread,
}: {
  groups: ReadonlyArray<{ workspace: Workspace; threads: Thread[] }>;
  collapsedIds: Record<string, boolean>;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  availableInstanceIds: ReadonlySet<string>;
  forkingThreadId: string | null;
  exportingThreadId: string | null;
  locale: string;
  platform: HostPlatform;
  logFilePath: string | null;
  hostActionsAvailable: boolean;
  onToggleCollapse: (workspaceId: string) => void;
  onSelectThread: (threadId: string, workspaceId: string) => void;
  onQuickNewThread: (workspace: Workspace) => void;
  onReorderWorkspaces: (workspaceIds: string[]) => void;
  onRequestRemoveWorkspace: (workspace: Workspace) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onForkThread: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread: (thread: Thread, format: ThreadExportFormat) => void;
  onRequestDeleteThread: (thread: Thread) => void;
}) {
  const workspaceIds = useMemo(
    () => groups.map(({ workspace }) => workspace.id),
    [groups],
  );
  const activeThreadWorkspaceId = useMemo(
    () => findOwningWorkspaceId(groups, activeThreadId),
    [activeThreadId, groups],
  );
  const forkingThreadWorkspaceId = useMemo(
    () => findOwningWorkspaceId(groups, forkingThreadId),
    [forkingThreadId, groups],
  );
  const exportingThreadWorkspaceId = useMemo(
    () => findOwningWorkspaceId(groups, exportingThreadId),
    [exportingThreadId, groups],
  );
  const sensors = useSensors(
    useSensor(MouseSensor, WORKSPACE_MOUSE_SENSOR_OPTIONS),
    useSensor(TouchSensor, WORKSPACE_TOUCH_SENSOR_OPTIONS),
    useSensor(KeyboardSensor, WORKSPACE_KEYBOARD_SENSOR_OPTIONS),
  );
  const handleDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (!over || active.id === over.id) return;
      const oldIndex = workspaceIds.indexOf(String(active.id));
      const newIndex = workspaceIds.indexOf(String(over.id));
      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
      onReorderWorkspaces(arrayMove([...workspaceIds], oldIndex, newIndex));
    },
    [onReorderWorkspaces, workspaceIds],
  );
  const handleMoveUp = useCallback(
    (workspaceId: string) => {
      const nextIds = moveWorkspaceByOffset(workspaceIds, workspaceId, -1);
      if (nextIds) onReorderWorkspaces(nextIds);
    },
    [onReorderWorkspaces, workspaceIds],
  );
  const handleMoveDown = useCallback(
    (workspaceId: string) => {
      const nextIds = moveWorkspaceByOffset(workspaceIds, workspaceId, 1);
      if (nextIds) onReorderWorkspaces(nextIds);
    },
    [onReorderWorkspaces, workspaceIds],
  );
  const handleSelectThread = useCallback(
    (thread: Thread, workspaceId: string) => {
      onSelectThread(thread.id, workspaceId);
    },
    [onSelectThread],
  );
  const resolveForkAvailability = useCallback(
    (thread: Thread, workspace: Workspace) =>
      evaluateSidebarThreadForkAvailability({
        thread,
        workspace,
        availableInstanceIds,
      }),
    [availableInstanceIds],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={WORKSPACE_DRAG_MODIFIERS}
      onDragEnd={handleDragEnd}
    >
      <SortableContext
        items={workspaceIds}
        strategy={verticalListSortingStrategy}
      >
        <div className="flex flex-col gap-3 pb-2">
          {groups.map(({ workspace, threads: ownedThreads }, index) => (
            <WorkspaceSidebarGroup
              key={workspace.id}
              workspace={workspace}
              threads={ownedThreads}
              activeThreadId={
                activeThreadWorkspaceId === workspace.id ? activeThreadId : null
              }
              isSelectedWorkspace={
                activeWorkspaceId === workspace.id && activeThreadId === null
              }
              isCollapsed={Boolean(collapsedIds[workspace.id])}
              locale={locale}
              platform={platform}
              logFilePath={logFilePath}
              hostActionsAvailable={hostActionsAvailable}
              canMoveUp={index > 0}
              canMoveDown={index < groups.length - 1}
              onMoveUp={handleMoveUp}
              onMoveDown={handleMoveDown}
              onToggleCollapse={onToggleCollapse}
              onSelectThread={handleSelectThread}
              onQuickNewThread={onQuickNewThread}
              onManageWorktrees={openManagedWorktreesDialog}
              onRelocate={relocateWorkspaceFromSidebar}
              onRequestRemove={onRequestRemoveWorkspace}
              onRenameThread={onRenameThread}
              onForkThread={onForkThread}
              resolveForkAvailability={resolveForkAvailability}
              forkingThreadId={
                forkingThreadWorkspaceId === workspace.id
                  ? forkingThreadId
                  : null
              }
              exportingThreadId={
                exportingThreadWorkspaceId === workspace.id
                  ? exportingThreadId
                  : null
              }
              onTogglePinThread={onTogglePinThread}
              onArchiveThread={onArchiveThread}
              onExportThread={onExportThread}
              onRequestDeleteThread={onRequestDeleteThread}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}

// Renders the scrollable workspace viewport, separating loading, error/retry, empty, and populated states.
function SidebarScrollBody({
  hasGroups,
  workspacesLoading,
  threadsLoading,
  workspacesError,
  threadsError,
  onRetryWorkspaces,
  onRetryThreads,
  workspaceList,
}: {
  hasGroups: boolean;
  workspacesLoading: boolean;
  threadsLoading: boolean;
  workspacesError: boolean;
  threadsError: boolean;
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
  pendingRemoveWorkspace,
  onConfirmDeleteThread,
  onConfirmRemoveWorkspace,
  onCloseDeleteThread,
  onCloseRemoveWorkspace,
}: {
  pendingDeleteThread: Thread | null;
  pendingRemoveWorkspace: {
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null;
  onConfirmDeleteThread: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onConfirmRemoveWorkspace: (workspace: Workspace) => Promise<boolean>;
  onCloseDeleteThread: () => void;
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

  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);
  const [pendingDeleteThread, setPendingDeleteThread] = useState<Thread | null>(
    null,
  );
  const [pendingRemoveWorkspace, setPendingRemoveWorkspace] = useState<{
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null>(null);

  const isMac = platform === "macos";
  const { sidebarToggleShortcut, newThreadShortcut, searchShortcut } =
    formatSidebarShortcuts(platform, shortcutOverrides);

  const grouped = useMemo(
    () => groupThreadsByWorkspace(workspaces, threads, ""),
    [threads, workspaces],
  );

  // Removes empty workspaces immediately and opens a single confirmation dialog when data would cascade.
  const handleRequestRemoveWorkspace = useCallback((workspace: Workspace) => {
    void requestRemoveWorkspace(workspace, setPendingRemoveWorkspace);
  }, []);

  // Executes confirmed cascading removal for the staged workspace.
  const handleConfirmRemoveWorkspace = useCallback(
    async (workspace: Workspace): Promise<boolean> => {
      return removeWorkspaceFromList(workspace.id);
    },
    [],
  );

  // Toggles expanded/collapsed state for a single workspace folder group.
  const toggleWorkspaceCollapsed = useCallback((workspaceId: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [workspaceId]: !prev[workspaceId],
    }));
  }, []);

  // Opens the Home composer draft pre-bound to the selected workspace and expands its group if collapsed.
  const handleQuickNewThread = useCallback(
    (workspace: Workspace) => {
      setCollapsedIds((prev) =>
        prev[workspace.id] ? { ...prev, [workspace.id]: false } : prev,
      );
      startNewThread(workspace.id);
    },
    [startNewThread],
  );

  // Persists reordered workspace IDs after drag-and-drop or keyboard move actions.
  const handleReorderWorkspaces = useCallback((nextIds: string[]) => {
    void reorderWorkspaceList(nextIds);
  }, []);

  // Persists a manually edited sidebar thread title.
  const handleRenameThread = useCallback(
    async (thread: Thread, title: string): Promise<boolean> => {
      const updated = await renameWorkspaceThread(thread.id, title);
      return updated !== null;
    },
    [],
  );

  // Forks a sidebar thread at its latest state into the current root or a new managed worktree.
  const handleForkThread = useCallback(
    async (thread: Thread, target: ForkThreadTarget): Promise<void> => {
      if (forkingThreadId !== null) return;
      setForkingThreadId(thread.id);
      try {
        await executeForkThread({
          sourceThreadId: thread.id,
          target,
        });
      } finally {
        setForkingThreadId((current) =>
          current === thread.id ? null : current,
        );
      }
    },
    [forkingThreadId],
  );

  // Toggles pin state for a thread row.
  const handleTogglePinThread = useCallback(
    async (thread: Thread, pinned: boolean): Promise<void> => {
      await toggleThreadPinned(thread.id, pinned);
    },
    [],
  );

  // Archives an idle thread from the sidebar row hover action or context menu with an Undo toast.
  const handleArchiveThread = useCallback(
    async (thread: Thread): Promise<void> => {
      await archiveThreadWithUndoToast(thread);
    },
    [],
  );

  // Exports a sidebar thread directly from its right-click context menu.
  const handleExportThread = useCallback(
    (thread: Thread, format: ThreadExportFormat) => {
      void runExport(thread, format);
    },
    [runExport],
  );

  // Executes confirmed deletion for the thread currently staged in the confirmation modal.
  const handleConfirmDeleteThread = useCallback(
    async (thread: Thread, options?: DeleteThreadOptions): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread, { options });
      return result !== null;
    },
    [],
  );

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
          onOpenSearch={() => setCommandPaletteOpen(true)}
        />

        <SidebarScrollBody
          hasGroups={grouped.groups.length > 0}
          workspacesLoading={workspacesLoading}
          threadsLoading={threadsLoading}
          workspacesError={workspacesError}
          threadsError={threadsError}
          onRetryWorkspaces={() => {
            void refetchWorkspaces();
          }}
          onRetryThreads={() => {
            void refetchThreads();
          }}
          workspaceList={
            <SidebarWorkspaceList
              groups={grouped.groups}
              collapsedIds={collapsedIds}
              activeWorkspaceId={
                activeView === "home" ? activeWorkspaceId : null
              }
              activeThreadId={activeView === "home" ? activeThreadId : null}
              availableInstanceIds={availableInstanceIds}
              forkingThreadId={forkingThreadId}
              exportingThreadId={exportingThreadId}
              locale={i18n.language}
              platform={platform}
              logFilePath={logFilePath}
              hostActionsAvailable={hostActionsAvailable}
              onToggleCollapse={toggleWorkspaceCollapsed}
              onSelectThread={selectThread}
              onQuickNewThread={handleQuickNewThread}
              onReorderWorkspaces={handleReorderWorkspaces}
              onRequestRemoveWorkspace={handleRequestRemoveWorkspace}
              onRenameThread={handleRenameThread}
              onForkThread={handleForkThread}
              onTogglePinThread={handleTogglePinThread}
              onArchiveThread={handleArchiveThread}
              onExportThread={handleExportThread}
              onRequestDeleteThread={setPendingDeleteThread}
            />
          }
        />
      </div>

      <ShellSidebarFooter
        theme={theme}
        onSelectTheme={(nextTheme) => void setTheme(nextTheme)}
        settingsActive={false}
        onOpenSettings={() => setActiveView("settings")}
        leadingSlot={<SidebarFooterHelpMenu />}
      />

      <SidebarDialogs
        pendingDeleteThread={pendingDeleteThread}
        pendingRemoveWorkspace={pendingRemoveWorkspace}
        onConfirmDeleteThread={handleConfirmDeleteThread}
        onConfirmRemoveWorkspace={handleConfirmRemoveWorkspace}
        onCloseDeleteThread={() => setPendingDeleteThread(null)}
        onCloseRemoveWorkspace={() => setPendingRemoveWorkspace(null)}
      />
    </aside>
  );
}
