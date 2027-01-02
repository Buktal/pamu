/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable search, workspace/thread tree, delete modal, and compact footer.
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { CheckSquare, Clock, MessageCirclePlus, Search } from "lucide-react";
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
import { SidebarFilterBar } from "./SidebarFilterBar";
import {
  SidebarLoadingSkeleton,
  SidebarQueryErrorAlert,
} from "./SidebarQueryStates";
import { SidebarWorkspaceList } from "./SidebarWorkspaceList";
import { useSidebarBulkControls } from "./useSidebarBulkControls";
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

// Renders the workspace section heading with Search and Select mode toggle actions.
function SidebarThreadListHeader({
  searchDialogOpen,
  searchShortcut,
  isMac,
  selectionMode,
  onOpenSearch,
  onToggleSelectionMode,
}: {
  searchDialogOpen: boolean;
  searchShortcut: string;
  isMac: boolean;
  selectionMode: boolean;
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
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="sidebar-select-toggle"
              aria-label={t("sidebar.selectToggle")}
              aria-pressed={selectionMode}
              onClick={onToggleSelectionMode}
              className={
                selectionMode
                  ? "shrink-0 bg-selected text-foreground hover:bg-selected"
                  : "shrink-0 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              }
            />
          }
        >
          <CheckSquare className="size-3.5" />
        </TooltipTrigger>
        <AppTooltipContent side="top">
          <span className="text-sm">
            {selectionMode
              ? t("sidebar.exitSelectMode")
              : t("sidebar.selectToggle")}
          </span>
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

// Renders the empty state when active sidebar status or tag filters match no threads.
function SidebarFilterEmptyState({
  onClearFilters,
}: {
  onClearFilters: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="sidebar-filter-empty"
      className="flex flex-col items-start gap-2 px-4 py-5 text-sm text-muted-foreground"
    >
      <p className="font-medium text-foreground">
        {t("sidebar.noFilteredThreadsTitle")}
      </p>
      <p className="text-xs text-subtle-foreground">
        {t("sidebar.noFilteredThreadsDescription")}
      </p>
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="sidebar-clear-filters"
        onClick={onClearFilters}
      >
        {t("sidebar.clearFiltersAction")}
      </Button>
    </div>
  );
}
// Renders the scrollable workspace viewport, separating loading, error/retry, empty, and populated states.
function SidebarScrollBody({
  hasGroups,
  isFilteredEmpty,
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
  isFilteredEmpty: boolean;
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
        ) : (
          <SidebarEmptyWorkspaces />
        )
      ) : isFilteredEmpty ? (
        <SidebarFilterEmptyState onClearFilters={onClearFilters} />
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

  const bulk = useSidebarBulkControls({
    groups: ctrl.grouped.groups,
    unmatchedThreads: ctrl.grouped.unmatchedThreads,
    threads: ctrl.threadsQuery.threads,
    collapsedIds: ctrl.collapsedIds,
    hasBlockingModalOpen:
      commandPaletteOpen ||
      ctrl.pendingDeleteThread !== null ||
      ctrl.pendingRemoveWorkspace !== null,
  });

  const hasSidebarGroups =
    ctrl.grouped.groups.length > 0 || ctrl.grouped.unmatchedThreads.length > 0;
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
          selectionMode={bulk.selectionMode}
          onOpenSearch={() => setCommandPaletteOpen(true)}
          onToggleSelectionMode={bulk.toggleSelectionMode}
        />

        {hasSidebarGroups && (
          <SidebarFilterBar
            statusFilter={bulk.statusFilter}
            availableTags={bulk.availableTags}
            selectedTagKeys={bulk.selectedTagKeys}
            onChangeStatusFilter={bulk.setStatusFilter}
            onToggleTagFilter={bulk.toggleTagFilter}
          />
        )}

        <SidebarScrollBody
          hasGroups={hasSidebarGroups}
          isFilteredEmpty={
            bulk.hasActiveFilter &&
            bulk.filteredGroups.length === 0 &&
            bulk.filteredUnmatchedThreads.length === 0
          }
          workspacesLoading={ctrl.workspacesQuery.isLoading}
          threadsLoading={ctrl.threadsQuery.isLoading}
          workspacesError={ctrl.workspacesQuery.isError}
          threadsError={ctrl.threadsQuery.isError}
          onClearFilters={bulk.clearFilters}
          onRetryWorkspaces={() => {
            void ctrl.workspacesQuery.refetch();
          }}
          onRetryThreads={() => {
            void ctrl.threadsQuery.refetch();
          }}
          workspaceList={
            <SidebarWorkspaceList
              groups={bulk.filteredGroups}
              unmatchedThreads={bulk.filteredUnmatchedThreads}
              collapsedIds={ctrl.collapsedIds}
              activeWorkspaceId={
                ctrl.activeView === "home" ? ctrl.activeWorkspaceId : null
              }
              activeThreadId={ctrl.effectiveActiveThreadId}
              selectionMode={bulk.selectionMode}
              selectedThreadIds={bulk.selectedThreadIds}
              availableInstanceIds={ctrl.availableInstanceIds}
              forkingThreadId={ctrl.forkingThreadId}
              exportingThreadId={ctrl.exportingThreadId}
              locale={i18n.language}
              platform={platform}
              logFilePath={logFilePath}
              hostActionsAvailable={ctrl.hostActionsAvailable}
              onToggleCollapse={ctrl.toggleWorkspaceCollapsed}
              onSelectThread={selectThread}
              onToggleThreadSelection={bulk.toggleThreadSelection}
              onManageThreadTags={bulk.openSingleTagDialog}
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

        {bulk.selectionMode && (
          <SidebarBulkActionBar
            selectedCount={bulk.selectedThreadIds.size}
            visibleCount={bulk.orderedVisibleIds.length}
            allVisibleSelected={bulk.allVisibleSelected}
            busy={bulk.bulkBusy}
            onToggleSelectAll={bulk.toggleSelectAllVisible}
            onArchiveSelected={() => void bulk.handleBulkArchiveSelected()}
            onTagSelected={bulk.openBulkTagDialog}
            onDeleteSelected={bulk.openBulkDeleteDialog}
            onCancel={bulk.exitSelectionMode}
          />
        )}
      </div>

      <ShellSidebarFooter
        theme={theme}
        onSelectTheme={(nextTheme) => void setTheme(nextTheme)}
        settingsActive={false}
        onOpenSettings={() => setActiveView("settings")}
        leadingSlot={<SidebarFooterHelpMenu />}
      />

      <SidebarDialogs
        pendingDeleteThread={ctrl.pendingDeleteThread}
        pendingBatchDelete={bulk.pendingBatchDelete}
        pendingRemoveWorkspace={ctrl.pendingRemoveWorkspace}
        tagDialogTarget={bulk.tagDialogTarget}
        suggestedTags={bulk.suggestedTagLabels}
        onConfirmDeleteThread={ctrl.handleConfirmDeleteThread}
        onConfirmBatchDelete={bulk.handleConfirmBatchDelete}
        onConfirmRemoveWorkspace={ctrl.handleConfirmRemoveWorkspace}
        onSaveSingleTags={bulk.handleSaveSingleTags}
        onSaveBulkTags={bulk.handleSaveBulkTags}
        onCloseDeleteThread={() => ctrl.setPendingDeleteThread(null)}
        onCloseBatchDelete={() => bulk.setPendingBatchDelete(null)}
        onCloseRemoveWorkspace={() => ctrl.setPendingRemoveWorkspace(null)}
        onCloseTagDialog={() => bulk.setTagDialogTarget(null)}
      />
    </aside>
  );
}
