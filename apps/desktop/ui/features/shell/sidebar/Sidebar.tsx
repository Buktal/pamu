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
import {
  Download,
  FolderOpen,
  FolderPlus,
  Monitor,
  Moon,
  PlusCircle,
  Search,
  Settings,
  Store,
  Sun,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { previewThreadDelete } from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useProviderInstances } from "@/features/providers";
import { openNativeSessionImportDialog } from "@/features/session-import";
import { useStorageQuota } from "@/features/storage";
import {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
  useThreadExport,
} from "@/features/threads";
import { useUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard";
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
} from "@/features/workspaces";
import { openManagedWorktreesDialog } from "@/features/worktrees/manage";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useDialogStore, useNavigationStore, useSettingsStore } from "@/state";
import { ThreadDeleteDialog } from "./ThreadDeleteDialog";
import { WorkspaceSidebarGroup } from "./WorkspaceSidebarGroup";

// Selects the icon representing the currently active theme preference.
function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") return <Sun />;
  if (theme === "dark") return <Moon />;
  return <Monitor />;
}

// Left navigation rail shown in workspace mode across light and dark themes.
export function Sidebar() {
  const { t, i18n } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const openMarketplace = useNavigationStore((state) => state.openMarketplace);
  const selectThread = useNavigationStore((state) => state.selectThread);
  const startNewTask = useNavigationStore((state) => state.startNewTask);
  const searchDialogOpen = useDialogStore((state) => state.searchDialogOpen);
  const setSearchDialogOpen = useDialogStore(
    (state) => state.setSearchDialogOpen,
  );
  const theme = useSettingsStore((state) => state.settings.theme);
  const cycleTheme = useSettingsStore((state) => state.cycleTheme);
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );
  const requestRemoveWorkspace = useUnsavedGuardStore(
    (state) => state.requestRemoveWorkspace,
  );

  const { activeInstance, instances } = useProviderInstances();
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const { isReadOnly: quotaReadOnly } = useStorageQuota();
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

  const isMac = platform === "macos";
  const newTaskShortcut = formatShortcutKeys(
    getShortcutSpec("new-task"),
    platform,
  ).join(isMac ? "" : "+");
  const searchShortcut = formatShortcutKeys(
    getShortcutSpec("search-threads"),
    platform,
  ).join(isMac ? "" : "+");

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

  // Creates a new thread bound to a specific workspace, guarding cross-workspace switches with unsaved buffers.
  const handleQuickNewThread = (workspace: Workspace) => {
    if (quotaReadOnly) return;
    requestWorkspaceSwitch({
      fromWorkspaceId: activeWorkspaceId,
      toWorkspaceId: workspace.id,
      onProceed: () => {
        void createWorkspaceThread({
          workspace,
          instanceId: activeInstance.instance.id,
        });
      },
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
      className="flex h-full w-64 shrink-0 flex-col bg-sidebar text-sidebar-foreground select-none"
    >
      <div
        data-tauri-drag-region
        className={cn(
          "flex h-12 shrink-0 items-center gap-2 px-3.5",
          isMac && "pl-20",
        )}
      >
        <BrandBadge />
      </div>

      <div className="flex flex-col gap-0.5 px-2.5 pb-3">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            onClick={() => startNewTask()}
            className="h-9 min-w-0 flex-1 justify-between rounded-lg px-2.5 font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <PlusCircle className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{t("sidebar.newTask")}</span>
            </span>
            <span className="font-mono text-ui-xs text-subtle-foreground">
              {newTaskShortcut}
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
                  onClick={() => {
                    const activeWorkspace =
                      workspaces.find((ws) => ws.id === activeWorkspaceId) ??
                      null;
                    openNativeSessionImportDialog({
                      workspaceId: activeWorkspace?.id ?? null,
                      workspacePath: activeWorkspace?.path ?? null,
                      defaultScope: "all",
                    });
                  }}
                  className="shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                />
              }
            >
              <Download className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">
                {t("sessionImport.entryAction")}
              </span>
            </TooltipContent>
          </Tooltip>
        </div>

        <Button
          type="button"
          variant="ghost"
          data-testid="sidebar-marketplace-button"
          aria-current={activeView === "marketplace" ? "page" : undefined}
          onClick={() => openMarketplace({ view: "store" })}
          className={cn(
            "h-9 w-full justify-start gap-2.5 rounded-lg px-2.5 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            activeView === "marketplace"
              ? "bg-selected font-medium text-foreground"
              : "font-normal text-sidebar-foreground",
          )}
        >
          <Store className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{t("sidebar.marketplace")}</span>
        </Button>

        <Button
          type="button"
          variant="ghost"
          data-testid="sidebar-search-button"
          onClick={() => setSearchDialogOpen(true)}
          className="h-9 w-full justify-between rounded-lg px-2.5 font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <span className="flex items-center gap-2.5">
            <Search className="size-4 text-muted-foreground" />
            <span>{t("sidebar.searchButton")}</span>
          </span>
          <span className="font-mono text-ui-xs text-subtle-foreground">
            {searchShortcut}
          </span>
        </Button>
      </div>

      <div className="mx-3 h-px bg-border-subtle" />

      <div className="flex min-h-0 flex-1 flex-col px-2.5 pt-3">
        <div className="flex items-center justify-between px-2 pb-2">
          <span className="text-ui-sm font-medium text-muted-foreground">
            {t("sidebar.threadListHeading")}
          </span>
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={!hostActionsAvailable}
                    aria-label={t("sidebar.openWorkspace")}
                    onClick={() => void openWorkspaceWithPicker()}
                    className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  />
                }
              >
                <FolderPlus />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{t("sidebar.openWorkspace")}</span>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="sidebar-search-trigger"
                    aria-label={t("sidebar.searchToggle")}
                    aria-expanded={searchDialogOpen}
                    onClick={() => setSearchDialogOpen(true)}
                    className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  />
                }
              >
                <Search />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{t("sidebar.searchToggle")}</span>
              </TooltipContent>
            </Tooltip>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1">
          <div className="px-1.5 pb-1.5 text-ui-xs font-medium text-subtle-foreground">
            {t("sidebar.projectsGroup")}
          </div>

          {grouped.groups.length === 0 ? (
            <div className="flex flex-col gap-2 px-1.5 py-2">
              <div className="flex items-center gap-2 text-ui-control text-muted-foreground">
                <FolderOpen className="size-3.5 text-subtle-foreground" />
                <span>{t("sidebar.emptyTitle")}</span>
              </div>
              <p className="pl-5 text-ui-sm text-subtle-foreground">
                {t("sidebar.emptyDescription")}
              </p>
              {hostActionsAvailable && (
                <div className="pl-5 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void openWorkspaceWithPicker()}
                    className="gap-1.5 bg-surface"
                  >
                    <FolderPlus />
                    <span>{t("sidebar.openWorkspace")}</span>
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 pb-2">
              {grouped.groups.map(({ workspace, threads: ownedThreads }) => {
                const isCollapsed = Boolean(collapsedIds[workspace.id]);
                const isSelectedWorkspace =
                  activeWorkspaceId === workspace.id && activeThreadId === null;
                return (
                  <WorkspaceSidebarGroup
                    key={workspace.id}
                    workspace={workspace}
                    threads={ownedThreads}
                    activeThreadId={activeThreadId}
                    isSelectedWorkspace={isSelectedWorkspace}
                    isCollapsed={isCollapsed}
                    hasArchivedThreads={archivedWorkspaceIds.has(workspace.id)}
                    locale={i18n.language}
                    hostActionsAvailable={hostActionsAvailable}
                    quotaReadOnly={quotaReadOnly}
                    onToggleCollapse={() =>
                      toggleWorkspaceCollapsed(workspace.id)
                    }
                    onSelectWorkspace={() =>
                      requestWorkspaceSwitch({
                        fromWorkspaceId: activeWorkspaceId,
                        toWorkspaceId: workspace.id,
                        onProceed: () => startNewTask(workspace.id),
                      })
                    }
                    onSelectThread={(thread) =>
                      requestWorkspaceSwitch({
                        fromWorkspaceId: activeWorkspaceId,
                        toWorkspaceId: workspace.id,
                        onProceed: () => selectThread(thread.id, workspace.id),
                      })
                    }
                    onQuickNewThread={() => handleQuickNewThread(workspace)}
                    onImportNativeSessions={() =>
                      openNativeSessionImportDialog({
                        workspaceId: workspace.id,
                        workspacePath: workspace.path,
                      })
                    }
                    onManageWorktrees={() =>
                      openManagedWorktreesDialog(workspace.id)
                    }
                    onRelocate={() =>
                      void relocateWorkspaceWithPicker(workspace.id)
                    }
                    onRemoveEmpty={() =>
                      requestRemoveWorkspace({
                        workspaceId: workspace.id,
                        onProceed: () => {
                          void removeEmptyWorkspace(workspace.id);
                        },
                      })
                    }
                    onRenameThread={handleRenameThread}
                    onForkThread={handleForkThread}
                    resolveForkAvailability={(thread) =>
                      evaluateSidebarThreadForkAvailability({
                        thread,
                        workspace,
                        quotaReadOnly,
                        availableInstanceIds,
                      })
                    }
                    forkingThreadId={forkingThreadId}
                    onTogglePinThread={handleTogglePinThread}
                    onArchiveThread={handleArchiveThread}
                    onExportThread={handleExportThread}
                    onRequestDeleteThread={setPendingDeleteThread}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface text-ui-xs font-medium text-muted-foreground">
            D
          </span>
          <span className="truncate text-ui-control font-medium text-sidebar-foreground">
            {t("sidebar.localLabel")}
          </span>
        </div>

        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("sidebar.quickTheme")}
                  onClick={() => void cycleTheme()}
                  className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                />
              }
            >
              <ThemeIcon theme={theme} />
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="text-ui-sm">{t("sidebar.quickTheme")}</span>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("sidebar.settings")}
                  onClick={() => setActiveView("settings")}
                  className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                />
              }
            >
              <Settings />
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="text-ui-sm">{t("sidebar.settings")}</span>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      <ThreadDeleteDialog
        thread={pendingDeleteThread}
        onInspectImpact={previewThreadDelete}
        onConfirmDelete={handleConfirmDeleteThread}
        onClose={() => setPendingDeleteThread(null)}
      />
    </aside>
  );
}
