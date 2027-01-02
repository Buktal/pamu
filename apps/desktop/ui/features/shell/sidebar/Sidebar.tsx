/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, quick status/tag filters, workspace/thread tree,
 * multi-select bulk action bar, confirmation modals, and compact footer.
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { cn } from "cn";
import { Clock, ListChecks, MessageCirclePlus, Search } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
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
import { resolveActiveLogFilePath } from "@/features/shell/thread-menu";
import { BrandSidebarToggleButton } from "@/features/shell/titlebar/TitleBar";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import {
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { SidebarBulkActionBar } from "./SidebarBulkActionBar";
import { SidebarDialogs } from "./SidebarDialogs";
import {
  SidebarFilteredEmptyState,
  SidebarFilterStrip,
} from "./SidebarFilterStrip";
import {
  SidebarLoadingSkeleton,
  SidebarQueryErrorAlert,
} from "./SidebarQueryStates";
import { SidebarWorkspaceList } from "./SidebarWorkspaceList";
import { useSidebarController } from "./useSidebarController";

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

// Renders the workspace section heading with the search trigger and multi-select toggle button.
function SidebarThreadListHeader({
  searchDialogOpen,
  searchShortcut,
  isMac,
  selectionMode,
  hasThreads,
  onOpenSearch,
  onToggleSelectionMode,
}: {
  searchDialogOpen: boolean;
  searchShortcut: string;
  isMac: boolean;
  selectionMode: boolean;
  hasThreads: boolean;
  onOpenSearch: () => void;
  onToggleSelectionMode: () => void;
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
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="sidebar-select-mode-toggle"
        aria-pressed={selectionMode}
        disabled={!hasThreads && !selectionMode}
        onClick={onToggleSelectionMode}
        className={cn(
          "h-6 shrink-0 gap-1 rounded-md px-2 text-xs",
          selectionMode
            ? "bg-primary-surface font-medium text-primary-surface-foreground hover:bg-primary-surface"
            : "font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
        )}
      >
        <ListChecks className="size-3" />
        <span>
          {selectionMode
            ? t("sidebar.selectModeDone")
            : t("sidebar.selectMode")}
        </span>
      </Button>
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

// Renders the scrollable workspace viewport, separating loading, error/retry, empty, filtered-empty, and populated states.
function SidebarScrollBody({
  hasGroups,
  hasActiveFilter,
  hasAnyWorkspaces,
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
  hasAnyWorkspaces: boolean;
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
        ) : hasActiveFilter && hasAnyWorkspaces ? (
          <SidebarFilteredEmptyState onClearFilters={onClearFilters} />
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
  const ctrl = useSidebarController();

  const isMac = platform === "macos";
  const { sidebarToggleShortcut, newThreadShortcut, searchShortcut } =
    formatSidebarShortcuts(platform, shortcutOverrides);
  const hasActiveThreads = ctrl.threadsQuery.threads.some(
    (thread) => thread.archivedAt === null,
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
        schedulesActive={ctrl.activeView === "schedules"}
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
          selectionMode={ctrl.selection.selectionMode}
          hasThreads={hasActiveThreads}
          onOpenSearch={() => setCommandPaletteOpen(true)}
          onToggleSelectionMode={ctrl.selection.toggleSelectionMode}
        />

        <SidebarFilterStrip
          statusFilter={ctrl.statusFilter}
          tagFilter={ctrl.tagFilter}
          availableTags={ctrl.availableTags}
          onChangeStatusFilter={ctrl.setStatusFilter}
          onChangeTagFilter={ctrl.setTagFilter}
        />

        <SidebarScrollBody
          hasGroups={
            ctrl.grouped.groups.length > 0 ||
            ctrl.grouped.unmatchedThreads.length > 0
          }
          hasActiveFilter={ctrl.hasActiveFilter}
          hasAnyWorkspaces={
            ctrl.workspacesQuery.workspaces.length > 0 || hasActiveThreads
          }
          workspacesLoading={ctrl.workspacesQuery.isLoading}
          threadsLoading={ctrl.threadsQuery.isLoading}
          workspacesError={ctrl.workspacesQuery.isError}
          threadsError={ctrl.threadsQuery.isError}
          onClearFilters={ctrl.handleClearFilters}
          onRetryWorkspaces={() => {
            void ctrl.workspacesQuery.refetch();
          }}
          onRetryThreads={() => {
            void ctrl.threadsQuery.refetch();
          }}
          workspaceList={
            <SidebarWorkspaceList
              groups={ctrl.grouped.groups}
              unmatchedThreads={ctrl.grouped.unmatchedThreads}
              collapsedIds={ctrl.collapsedIds}
              showAllThreads={ctrl.hasActiveFilter}
              selectionMode={ctrl.selection.selectionMode}
              selectedThreadIds={ctrl.selection.selectedThreadIds}
              activeWorkspaceId={
                ctrl.activeView === "home" ? ctrl.activeWorkspaceId : null
              }
              activeThreadId={ctrl.effectiveActiveThreadId}
              availableInstanceIds={ctrl.availableInstanceIds}
              forkingThreadId={ctrl.forkingThreadId}
              exportingThreadId={ctrl.exportingThreadId}
              locale={i18n.language}
              platform={platform}
              logFilePath={logFilePath}
              hostActionsAvailable={ctrl.hostActionsAvailable}
              onToggleCollapse={ctrl.toggleWorkspaceCollapsed}
              onSelectThread={selectThread}
              onToggleBulkSelectThread={ctrl.handleToggleBulkSelectThread}
              onEditThreadTags={ctrl.handleEditSingleThreadTags}
              onQuickNewThread={ctrl.handleQuickNewThread}
              onReorderWorkspaces={ctrl.handleReorderWorkspaces}
              onRequestRemoveWorkspace={ctrl.handleRequestRemoveWorkspace}
              onRenameThread={ctrl.handleRenameThread}
              onForkThread={ctrl.handleForkThread}
              onTogglePinThread={ctrl.handleTogglePinThread}
              onArchiveThread={ctrl.handleArchiveThread}
              onExportThread={ctrl.handleExportThread}
              onRequestDeleteThread={ctrl.setPendingDeleteThread}
            />
          }
        />
      </div>

      {ctrl.selection.selectionMode ? (
        <SidebarBulkActionBar
          selectedCount={ctrl.selection.selectedCount}
          visibleCount={ctrl.visibleThreadIds.length}
          allVisibleSelected={ctrl.selection.allVisibleSelected}
          busy={ctrl.bulkBusy}
          onToggleSelectAll={ctrl.selection.toggleSelectAllVisible}
          onArchive={() => void ctrl.handleBulkArchive()}
          onEditTags={ctrl.handleBulkEditTags}
          onDelete={ctrl.handleRequestBulkDelete}
          onCancel={ctrl.selection.exitSelectionMode}
        />
      ) : null}

      <ShellSidebarFooter
        theme={theme}
        onSelectTheme={(nextTheme) => void setTheme(nextTheme)}
        settingsActive={false}
        onOpenSettings={() => setActiveView("settings")}
        leadingSlot={<SidebarFooterHelpMenu />}
      />

      <SidebarDialogs
        pendingDeleteThread={ctrl.pendingDeleteThread}
        pendingBatchDelete={ctrl.pendingBatchDelete}
        pendingRemoveWorkspace={ctrl.pendingRemoveWorkspace}
        tagDialogThreads={ctrl.tagDialogThreads}
        suggestedTags={ctrl.availableTags}
        onConfirmDeleteThread={ctrl.handleConfirmDeleteThread}
        onConfirmBatchDelete={ctrl.handleConfirmBatchDelete}
        onConfirmRemoveWorkspace={ctrl.handleConfirmRemoveWorkspace}
        onSaveThreadTags={ctrl.handleSaveThreadTags}
        onCloseDeleteThread={() => ctrl.setPendingDeleteThread(null)}
        onCloseBatchDelete={() => ctrl.setPendingBatchDelete(null)}
        onCloseRemoveWorkspace={() => ctrl.setPendingRemoveWorkspace(null)}
        onCloseTagDialog={ctrl.closeTagDialog}
      />
    </aside>
  );
}
