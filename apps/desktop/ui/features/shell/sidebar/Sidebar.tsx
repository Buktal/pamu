/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable search, workspace/thread tree, delete modal, and compact footer.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  Thread,
  Workspace,
} from "@pamu/contracts";
import { MessageCirclePlus, Search } from "lucide-react";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { previewThreadDelete } from "@/agent/client";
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
import { BrandSidebarToggleButton } from "@/features/shell/titlebar/TitleBar";
import {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
} from "@/features/threads/fork";
import {
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import {
  archiveWorkspaceThread,
  createWorkspaceThread,
  deleteWorkspaceThread,
  relocateWorkspaceWithPicker,
  removeEmptyWorkspace,
  renameWorkspaceThread,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import {
  collectArchivedWorkspaceIds,
  groupThreadsByWorkspace,
} from "@/features/workspace/workspaceUtils";
import { openManagedWorktreesDialog } from "@/features/workspace/worktree-manage/managedWorktreesDialogStore";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { WorkspaceSidebarGroup } from "./WorkspaceSidebarGroup";
import { resolveWorkspaceQuickThreadOptions } from "./workspaceDefaultsModel";

const ThreadDeleteDialog = lazy(() =>
  import("@/components/thread-dialogs/ThreadDeleteDialog").then((m) => ({
    default: m.ThreadDeleteDialog,
  })),
);
const WorkspaceDefaultsDialog = lazy(() =>
  import("./WorkspaceDefaultsDialog").then((m) => ({
    default: m.WorkspaceDefaultsDialog,
  })),
);

// Renders the primary New Thread action row at the top of the sidebar.
function SidebarPrimaryActions({
  newThreadShortcut,
  onStartNewThread,
}: {
  newThreadShortcut: string;
  onStartNewThread: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1 px-2.5 py-3">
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
        <span className="font-sans text-xs font-normal text-placeholder-foreground">
          {newThreadShortcut}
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
    <div className="flex min-w-0 shrink-0 items-center gap-1 px-2.5 pb-1.5">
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

// Renders the quiet single-line empty workspace notice inside the sidebar scroll viewport.
function SidebarEmptyWorkspaces() {
  const { t } = useTranslation();
  return (
    <div className="px-5 py-2 text-sm text-placeholder-foreground">
      {t("sidebar.emptyTitle")}
    </div>
  );
}

// Renders the scrollable list of workspace groups and their threads inside the sidebar.
function SidebarWorkspaceList({
  groups,
  collapsedIds,
  activeWorkspaceId,
  activeThreadId,
  archivedWorkspaceIds,
  availableInstanceIds,
  forkingThreadId,
  locale,
  hostActionsAvailable,
  onToggleCollapse,
  onSelectThread,
  onQuickNewThread,
  onEditDefaults,
  onRenameThread,
  onForkThread,
  onTogglePinThread,
  onArchiveThread,
  onRequestDeleteThread,
}: {
  groups: ReadonlyArray<{ workspace: Workspace; threads: Thread[] }>;
  collapsedIds: Record<string, boolean>;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  archivedWorkspaceIds: ReadonlySet<string>;
  availableInstanceIds: ReadonlySet<string>;
  forkingThreadId: string | null;
  locale: string;
  hostActionsAvailable: boolean;
  onToggleCollapse: (workspaceId: string) => void;
  onSelectThread: (threadId: string, workspaceId: string) => void;
  onQuickNewThread: (workspace: Workspace) => void;
  onEditDefaults: (workspace: Workspace) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onForkThread: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onRequestDeleteThread: (thread: Thread) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 pb-2">
      {groups.map(({ workspace, threads: ownedThreads }) => (
        <WorkspaceSidebarGroup
          key={workspace.id}
          workspace={workspace}
          threads={ownedThreads}
          activeThreadId={activeThreadId}
          isSelectedWorkspace={
            activeWorkspaceId === workspace.id && activeThreadId === null
          }
          isCollapsed={Boolean(collapsedIds[workspace.id])}
          hasArchivedThreads={archivedWorkspaceIds.has(workspace.id)}
          locale={locale}
          hostActionsAvailable={hostActionsAvailable}
          onToggleCollapse={() => onToggleCollapse(workspace.id)}
          onSelectThread={(thread) => onSelectThread(thread.id, workspace.id)}
          onQuickNewThread={() => onQuickNewThread(workspace)}
          onEditDefaults={() => onEditDefaults(workspace)}
          onManageWorktrees={() => openManagedWorktreesDialog(workspace.id)}
          onRelocate={() => void relocateWorkspaceWithPicker(workspace.id)}
          onRemoveEmpty={() => {
            void removeEmptyWorkspace(workspace.id);
          }}
          onRenameThread={onRenameThread}
          onForkThread={onForkThread}
          resolveForkAvailability={(thread) =>
            evaluateSidebarThreadForkAvailability({
              thread,
              workspace,
              availableInstanceIds,
            })
          }
          forkingThreadId={forkingThreadId}
          onTogglePinThread={onTogglePinThread}
          onArchiveThread={onArchiveThread}
          onRequestDeleteThread={onRequestDeleteThread}
        />
      ))}
    </div>
  );
}

// Left navigation rail shown in workspace mode across light and dark themes.
export function Sidebar({
  showHeaderToggle = true,
}: {
  showHeaderToggle?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const setActiveView = useNavigationStore((state) => state.setActiveView);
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
  const cycleTheme = useSettingsStore((state) => state.cycleTheme);

  const { activeInstance, instances } = useProviderInstances();
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const enabledInstanceIds = useMemo(
    () =>
      new Set(
        instances
          .filter((entry) => entry.instance.enabled)
          .map((entry) => entry.instance.id),
      ),
    [instances],
  );
  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const { archivedThreads } = useArchivedThreadsQuery();
  const hostActionsAvailable = isDesktopHost();

  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);
  const [pendingDeleteThread, setPendingDeleteThread] = useState<Thread | null>(
    null,
  );
  const [pendingDefaultsWorkspace, setPendingDefaultsWorkspace] =
    useState<Workspace | null>(null);

  const isMac = platform === "macos";
  const sidebarToggleShortcut = formatShortcutLabel(
    getShortcutSpec("toggle-sidebar"),
    platform,
  );
  const newThreadShortcut = formatShortcutLabel(
    getShortcutSpec("new-thread"),
    platform,
  );
  const searchShortcut = formatShortcutLabel(
    getShortcutSpec("search-threads"),
    platform,
  );

  const grouped = useMemo(
    () => groupThreadsByWorkspace(workspaces, threads, ""),
    [threads, workspaces],
  );
  const archivedWorkspaceIds = useMemo(
    () => collectArchivedWorkspaceIds(workspaces, archivedThreads),
    [archivedThreads, workspaces],
  );

  // Toggles expanded/collapsed state for a single workspace folder group.
  const toggleWorkspaceCollapsed = (workspaceId: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [workspaceId]: !prev[workspaceId],
    }));
  };

  // Creates a new thread bound to the selected workspace honoring its persisted default presets.
  const handleQuickNewThread = (workspace: Workspace) => {
    const resolved = resolveWorkspaceQuickThreadOptions({
      workspace,
      fallbackInstanceId: activeInstance.instance.id,
      enabledInstanceIds,
    });
    void createWorkspaceThread({
      workspace,
      ...resolved,
    });
  };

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

  // Archives an idle thread from the sidebar row menu.
  const handleArchiveThread = useCallback(
    async (thread: Thread): Promise<void> => {
      await archiveWorkspaceThread(thread);
    },
    [],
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
        onStartNewThread={() => startNewThread()}
      />

      <div aria-hidden="true" className="mx-3.5 border-t border-border/50" />

      <div className="flex min-h-0 flex-1 flex-col pt-3">
        <SidebarThreadListHeader
          searchDialogOpen={commandPaletteOpen}
          searchShortcut={searchShortcut}
          isMac={isMac}
          onOpenSearch={() => setCommandPaletteOpen(true)}
        />

        <ScrollFadeViewport className="flex min-h-0 flex-1 flex-col">
          {grouped.groups.length === 0 ? (
            <SidebarEmptyWorkspaces />
          ) : (
            <SidebarWorkspaceList
              groups={grouped.groups}
              collapsedIds={collapsedIds}
              activeWorkspaceId={activeWorkspaceId}
              activeThreadId={activeThreadId}
              archivedWorkspaceIds={archivedWorkspaceIds}
              availableInstanceIds={availableInstanceIds}
              forkingThreadId={forkingThreadId}
              locale={i18n.language}
              hostActionsAvailable={hostActionsAvailable}
              onToggleCollapse={toggleWorkspaceCollapsed}
              onSelectThread={selectThread}
              onQuickNewThread={handleQuickNewThread}
              onEditDefaults={setPendingDefaultsWorkspace}
              onRenameThread={handleRenameThread}
              onForkThread={handleForkThread}
              onTogglePinThread={handleTogglePinThread}
              onArchiveThread={handleArchiveThread}
              onRequestDeleteThread={setPendingDeleteThread}
            />
          )}
        </ScrollFadeViewport>
      </div>

      <ShellSidebarFooter
        theme={theme}
        onCycleTheme={() => void cycleTheme()}
        settingsActive={false}
        onOpenSettings={() => setActiveView("settings")}
      />

      <Suspense fallback={null}>
        {pendingDeleteThread !== null && (
          <ThreadDeleteDialog
            thread={pendingDeleteThread}
            onInspectImpact={previewThreadDelete}
            onConfirmDelete={handleConfirmDeleteThread}
            onClose={() => setPendingDeleteThread(null)}
          />
        )}

        {pendingDefaultsWorkspace !== null && (
          <WorkspaceDefaultsDialog
            workspace={pendingDefaultsWorkspace}
            onClose={() => setPendingDefaultsWorkspace(null)}
          />
        )}
      </Suspense>
    </aside>
  );
}
