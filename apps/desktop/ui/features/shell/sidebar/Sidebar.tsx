/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable search, workspace/thread tree, delete modal, and compact footer.
 */

import type {
  DeleteThreadOptions,
  ForkThreadTarget,
  ThemePreference,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Download,
  FolderOpen,
  FolderPlus,
  Monitor,
  Moon,
  PlusCircle,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { previewThreadDelete } from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import { ScrollFadeViewport } from "@/components/motion";
import { AppTooltipContent } from "@/components/Overlays";
import { ThreadDeleteDialog } from "@/components/thread-dialogs";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { useProviderInstances } from "@/features/providers";
import { openNativeSessionImportDialog } from "@/features/providers/session-import";
import { BrandSidebarToggleButton } from "@/features/shell/titlebar/TitleBar";
import {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
  useThreadExport,
} from "@/features/threads";
import {
  archiveWorkspaceThread,
  collectArchivedWorkspaceIds,
  createWorkspaceThread,
  deleteWorkspaceThread,
  groupThreadsByWorkspace,
  openWorkspaceWithPicker,
  relocateWorkspaceWithPicker,
  removeEmptyWorkspace,
  renameWorkspaceThread,
  toggleThreadPinned,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace";
import { openManagedWorktreesDialog } from "@/features/workspace/worktree-manage";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import {
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { WorkspaceDefaultsDialog } from "./WorkspaceDefaultsDialog";
import { WorkspaceSidebarGroup } from "./WorkspaceSidebarGroup";
import { resolveWorkspaceQuickThreadOptions } from "./workspaceDefaultsModel";

// Selects the icon representing the currently active theme preference.
function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") return <Sun />;
  if (theme === "dark") return <Moon />;
  return <Monitor />;
}

// Renders the primary New Thread and Native Session Import action row at the top of the sidebar.
function SidebarPrimaryActions({
  newThreadShortcut,
  onStartNewThread,
  onImportNativeSessions,
}: {
  newThreadShortcut: string;
  onStartNewThread: () => void;
  onImportNativeSessions: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1 px-2 py-3">
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          onClick={onStartNewThread}
          className="h-8 min-w-0 flex-1 justify-between rounded-lg px-2.5 text-base font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <span className="flex min-w-0 items-center gap-2">
            <PlusCircle className="size-4 shrink-0 text-sidebar-foreground" />
            <span className="truncate">{t("sidebar.newThread")}</span>
          </span>
          <span className="font-sans text-xs font-normal text-subtle-foreground">
            {newThreadShortcut}
          </span>
        </Button>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="sidebar-import-native-sessions"
                aria-label={t("sessionImport.entryActionShort")}
                onClick={onImportNativeSessions}
                className="shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              />
            }
          >
            <Download className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("sessionImport.entryAction")}</span>
          </AppTooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

// Renders the thread section heading with workspace picker and command palette search triggers.
function SidebarThreadListHeader({
  hostActionsAvailable,
  searchDialogOpen,
  searchShortcut,
  onOpenWorkspace,
  onOpenSearch,
}: {
  hostActionsAvailable: boolean;
  searchDialogOpen: boolean;
  searchShortcut: string;
  onOpenWorkspace: () => void;
  onOpenSearch: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 px-2 pb-2">
      <span className="min-w-0 flex-1 truncate px-2.5 text-base font-medium text-muted-foreground">
        {t("sidebar.threadListHeading")}
      </span>
      <div className="flex items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={!hostActionsAvailable}
                aria-label={t("sidebar.openWorkspace")}
                onClick={onOpenWorkspace}
                className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              />
            }
          >
            <FolderPlus className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("sidebar.openWorkspace")}</span>
          </AppTooltipContent>
        </Tooltip>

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
                className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              />
            }
          >
            <Search className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">
              {t("sidebar.searchToggle")} ({searchShortcut})
            </span>
          </AppTooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

// Renders the empty workspace onboarding state inside the sidebar scroll viewport.
function SidebarEmptyWorkspaces({
  hostActionsAvailable,
  onOpenWorkspace,
}: {
  hostActionsAvailable: boolean;
  onOpenWorkspace: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2 px-4 py-2">
      <div className="flex items-center gap-2 text-base text-muted-foreground">
        <FolderOpen className="size-4 text-subtle-foreground" />
        <span>{t("sidebar.emptyTitle")}</span>
      </div>
      <p className="pl-6 text-sm text-subtle-foreground">
        {t("sidebar.emptyDescription")}
      </p>
      {hostActionsAvailable && (
        <div className="pl-6 pt-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onOpenWorkspace}
            className="gap-1.5 bg-surface"
          >
            <FolderPlus />
            <span>{t("sidebar.openWorkspace")}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

// Renders the compact sidebar footer with brand badge, theme switcher, and settings button.
function SidebarFooter({
  theme,
  onCycleTheme,
  onOpenSettings,
}: {
  theme: ThemePreference;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-4 pr-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <BrandBadge className="size-6" />
        <span className="truncate text-base font-medium text-sidebar-foreground">
          {t("sidebar.localLabel")}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                aria-label={t("sidebar.quickTheme")}
                onClick={onCycleTheme}
                className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              />
            }
          >
            <ThemeIcon theme={theme} />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{t("sidebar.quickTheme")}</span>
          </AppTooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                aria-label={t("sidebar.settings")}
                onClick={onOpenSettings}
                className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              />
            }
          >
            <Settings />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{t("sidebar.settings")}</span>
          </AppTooltipContent>
        </Tooltip>
      </div>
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
  onSelectWorkspace,
  onSelectThread,
  onQuickNewThread,
  onEditDefaults,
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
  archivedWorkspaceIds: ReadonlySet<string>;
  availableInstanceIds: ReadonlySet<string>;
  forkingThreadId: string | null;
  locale: string;
  hostActionsAvailable: boolean;
  onToggleCollapse: (workspaceId: string) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onSelectThread: (threadId: string, workspaceId: string) => void;
  onQuickNewThread: (workspace: Workspace) => void;
  onEditDefaults: (workspace: Workspace) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onForkThread: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread: (thread: Thread, format: ThreadExportFormat) => Promise<void>;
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
          onSelectWorkspace={() => onSelectWorkspace(workspace.id)}
          onSelectThread={(thread) => onSelectThread(thread.id, workspace.id)}
          onQuickNewThread={() => onQuickNewThread(workspace)}
          onEditDefaults={() => onEditDefaults(workspace)}
          onImportNativeSessions={() =>
            openNativeSessionImportDialog({
              workspaceId: workspace.id,
              workspacePath: workspace.path,
            })
          }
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
          onExportThread={onExportThread}
          onRequestDeleteThread={onRequestDeleteThread}
        />
      ))}
    </div>
  );
}

// Left navigation rail shown in workspace mode across light and dark themes.
export function Sidebar() {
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
  const { runExport } = useThreadExport();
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
  const joiner = isMac ? "" : "+";
  const sidebarToggleShortcut = formatShortcutKeys(
    getShortcutSpec("toggle-sidebar"),
    platform,
  ).join(joiner);
  const newThreadShortcut = formatShortcutKeys(
    getShortcutSpec("new-thread"),
    platform,
  ).join(joiner);
  const searchShortcut = formatShortcutKeys(
    getShortcutSpec("search-threads"),
    platform,
  ).join(joiner);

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

  // Exports a single thread's full history as Markdown or JSON from the sidebar menu.
  const handleExportThread = useCallback(
    async (thread: Thread, format: ThreadExportFormat): Promise<void> => {
      await runExport(thread, format);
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
      <div
        data-tauri-drag-region
        className={cn(
          "flex h-12 shrink-0 items-center gap-1 px-3 transition-opacity duration-150 motion-reduce:transition-none",
          isMac && "pl-20",
        )}
      >
        <BrandSidebarToggleButton
          sidebarOpen={sidebarOpen}
          shortcutLabel={sidebarToggleShortcut}
          isMac={isMac}
          onToggle={toggleSidebar}
        />
      </div>

      <SidebarPrimaryActions
        newThreadShortcut={newThreadShortcut}
        onStartNewThread={() => startNewThread()}
        onImportNativeSessions={() => {
          const activeWorkspace =
            workspaces.find((ws) => ws.id === activeWorkspaceId) ?? null;
          openNativeSessionImportDialog({
            workspaceId: activeWorkspace?.id ?? null,
            workspacePath: activeWorkspace?.path ?? null,
            defaultScope: "all",
          });
        }}
      />

      <div className="flex min-h-0 flex-1 flex-col border-t border-border/50 pt-3">
        <SidebarThreadListHeader
          hostActionsAvailable={hostActionsAvailable}
          searchDialogOpen={commandPaletteOpen}
          searchShortcut={searchShortcut}
          onOpenWorkspace={() => void openWorkspaceWithPicker()}
          onOpenSearch={() => setCommandPaletteOpen(true)}
        />

        <ScrollFadeViewport className="flex min-h-0 flex-1 flex-col">
          <div className="ml-2 mr-1 flex h-7 shrink-0 items-center px-2.5 text-base font-medium text-subtle-foreground">
            {t("sidebar.projectsGroup")}
          </div>

          {grouped.groups.length === 0 ? (
            <SidebarEmptyWorkspaces
              hostActionsAvailable={hostActionsAvailable}
              onOpenWorkspace={() => void openWorkspaceWithPicker()}
            />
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
              onSelectWorkspace={startNewThread}
              onSelectThread={selectThread}
              onQuickNewThread={handleQuickNewThread}
              onEditDefaults={setPendingDefaultsWorkspace}
              onRenameThread={handleRenameThread}
              onForkThread={handleForkThread}
              onTogglePinThread={handleTogglePinThread}
              onArchiveThread={handleArchiveThread}
              onExportThread={handleExportThread}
              onRequestDeleteThread={setPendingDeleteThread}
            />
          )}
        </ScrollFadeViewport>
      </div>

      <SidebarFooter
        theme={theme}
        onCycleTheme={() => void cycleTheme()}
        onOpenSettings={() => setActiveView("settings")}
      />

      <ThreadDeleteDialog
        thread={pendingDeleteThread}
        onInspectImpact={previewThreadDelete}
        onConfirmDelete={handleConfirmDeleteThread}
        onClose={() => setPendingDeleteThread(null)}
      />

      <WorkspaceDefaultsDialog
        workspace={pendingDefaultsWorkspace}
        onClose={() => setPendingDefaultsWorkspace(null)}
      />
    </aside>
  );
}
