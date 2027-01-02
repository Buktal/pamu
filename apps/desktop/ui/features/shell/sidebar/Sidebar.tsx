/**
 * Renders the full-height workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, "Pending / Unread" filter toggle,
 * workspace/thread tree (including unmatched fallback threads), floating multi-select
 * batch bar, confirmation dialogs, and compact footer.
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { cn } from "cn";
import {
  CheckSquare,
  Clock,
  ListFilter,
  MessageCirclePlus,
  Search,
} from "lucide-react";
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
import { BrandSidebarToggleButton } from "@/features/shell/titlebar/TitleBar";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import { SidebarBulkActionBar } from "./bulk/SidebarBulkActionBar";
import { SidebarFilterBar } from "./bulk/SidebarFilterBar";
import { useSidebarBulkControls } from "./bulk/useSidebarBulkControls";
import { SidebarBatchActionBar } from "./SidebarBatchActionBar";
import { SidebarDialogs } from "./SidebarDialogs";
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

// Renders the workspace section heading, command palette search trigger, select-mode toggle, and Pending / Unread toggle.
export function SidebarThreadListHeader({
  searchDialogOpen,
  searchShortcut,
  isMac,
  attentionOnly,
  attentionCount,
  selectionMode = false,
  onOpenSearch,
  onToggleAttentionOnly,
  onToggleSelectionMode,
}: {
  searchDialogOpen: boolean;
  searchShortcut: string;
  isMac: boolean;
  attentionOnly: boolean;
  attentionCount: number;
  selectionMode?: boolean;
  onOpenSearch: () => void;
  onToggleAttentionOnly: () => void;
  onToggleSelectionMode?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-1 pr-1.5 pb-1.5 pl-2.5">
      <div className="flex min-w-0 items-center gap-1">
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
        {onToggleSelectionMode && (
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
        )}
      </div>

      <div className="flex min-w-0 items-center px-1">
        <Button
          type="button"
          variant={attentionOnly ? "secondary" : "ghost"}
          size="sm"
          data-testid="sidebar-attention-filter"
          aria-pressed={attentionOnly}
          onClick={onToggleAttentionOnly}
          className={cn(
            "h-7 max-w-full justify-start gap-1.5 rounded-md px-2 text-sm",
            attentionOnly
              ? "bg-selected font-medium text-foreground hover:bg-selected hover:text-foreground"
              : "font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
          )}
        >
          <ListFilter className="size-3.5 shrink-0" />
          <span className="truncate">{t("sidebar.attentionFilter")}</span>
          {attentionCount > 0 && (
            <span
              data-testid="sidebar-attention-filter-count"
              className="rounded-sm bg-surface px-1.5 text-xs font-medium text-muted-foreground tabular-nums"
            >
              {attentionCount}
            </span>
          )}
        </Button>
      </div>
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

// Renders the quiet empty state shown when the Pending / Unread filter matches zero chats.
export function SidebarAttentionEmptyState({
  onReset,
}: {
  onReset: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="sidebar-attention-empty"
      className="flex flex-col items-start gap-1.5 py-3 pr-4 pl-5"
    >
      <span className="text-sm text-subtle-foreground">
        {t("sidebar.attentionEmptyTitle")}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="sidebar-attention-empty-reset"
        onClick={onReset}
        className="h-auto p-0 text-sm font-normal text-primary-surface-foreground hover:bg-transparent hover:underline"
      >
        {t("sidebar.attentionEmptyReset")}
      </Button>
    </div>
  );
}

// Renders the scrollable workspace viewport, separating loading, error/retry, empty, and populated states.
function SidebarScrollBody({
  hasGroups,
  isFilteredEmpty,
  hasDisplayedItems,
  attentionOnly,
  workspacesLoading,
  threadsLoading,
  workspacesError,
  threadsError,
  onClearFilters,
  onRetryWorkspaces,
  onRetryThreads,
  onResetAttentionFilter,
  workspaceList,
}: {
  hasGroups: boolean;
  isFilteredEmpty: boolean;
  hasDisplayedItems: boolean;
  attentionOnly: boolean;
  workspacesLoading: boolean;
  threadsLoading: boolean;
  workspacesError: boolean;
  threadsError: boolean;
  onClearFilters: () => void;
  onRetryWorkspaces: () => void;
  onRetryThreads: () => void;
  onResetAttentionFilter: () => void;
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
        ) : attentionOnly ? (
          <SidebarAttentionEmptyState onReset={onResetAttentionFilter} />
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
          {attentionOnly && !hasDisplayedItems ? (
            <SidebarAttentionEmptyState onReset={onResetAttentionFilter} />
          ) : (
            workspaceList
          )}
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
  const { t } = useTranslation();
  const c = useSidebarController();
  const isMac = c.platform === "macos";
  const { sidebarToggleShortcut, newThreadShortcut, searchShortcut } =
    formatSidebarShortcuts(c.platform, c.shortcutOverrides);

  const bulk = useSidebarBulkControls({
    groups: c.displayedGroups,
    unmatchedThreads: c.displayedUnmatchedThreads,
    threads: c.threads,
    collapsedIds: c.collapsedIds,
    hasBlockingModalOpen:
      c.commandPaletteOpen ||
      c.pendingDeleteThread !== null ||
      c.pendingBatchDelete !== null ||
      c.pendingRemoveWorkspace !== null,
  });

  const handleToggleSelectionMode = () => {
    if (!bulk.selectionMode) {
      c.clearSelection();
    }
    bulk.toggleSelectionMode();
  };

  return (
    <aside
      aria-label={t("sidebar.threadListHeading")}
      className="flex h-full w-full min-w-0 flex-1 flex-col bg-transparent text-sidebar-foreground select-none"
    >
      <ShellSidebarHeader platform={c.platform}>
        {showHeaderToggle ? (
          <BrandSidebarToggleButton
            sidebarOpen={c.sidebarOpen}
            shortcutLabel={sidebarToggleShortcut}
            isMac={isMac}
            onToggle={c.toggleSidebar}
          />
        ) : (
          <span aria-hidden="true" className="size-7 shrink-0" />
        )}
      </ShellSidebarHeader>

      <SidebarPrimaryActions
        newThreadShortcut={newThreadShortcut}
        schedulesActive={c.activeView === "schedules"}
        onStartNewThread={() => {
          c.clearSelection();
          bulk.exitSelectionMode();
          c.startNewThread();
        }}
        onOpenSchedules={() => {
          c.clearSelection();
          bulk.exitSelectionMode();
          c.openSchedules();
        }}
      />

      <div
        aria-hidden="true"
        className="mr-2.5 ml-3.5 border-t border-border/50"
      />

      <div className="flex min-h-0 flex-1 flex-col pt-3">
        <SidebarThreadListHeader
          searchDialogOpen={c.commandPaletteOpen}
          searchShortcut={searchShortcut}
          isMac={isMac}
          attentionOnly={c.attentionOnly}
          attentionCount={c.attentionCount}
          selectionMode={bulk.selectionMode}
          onOpenSearch={() => c.setCommandPaletteOpen(true)}
          onToggleAttentionOnly={c.toggleAttentionOnly}
          onToggleSelectionMode={handleToggleSelectionMode}
        />

        {c.hasGroups && (
          <SidebarFilterBar
            statusFilter={bulk.statusFilter}
            availableTags={bulk.availableTags}
            selectedTagKeys={bulk.selectedTagKeys}
            onChangeStatusFilter={bulk.setStatusFilter}
            onToggleTagFilter={bulk.toggleTagFilter}
          />
        )}

        <SidebarScrollBody
          hasGroups={c.hasGroups}
          isFilteredEmpty={
            bulk.hasActiveFilter &&
            bulk.filteredGroups.length === 0 &&
            bulk.filteredUnmatchedThreads.length === 0
          }
          hasDisplayedItems={
            c.displayedGroups.length > 0 ||
            c.displayedUnmatchedThreads.length > 0
          }
          attentionOnly={c.attentionOnly}
          workspacesLoading={c.workspacesLoading}
          threadsLoading={c.threadsLoading}
          workspacesError={c.workspacesError}
          threadsError={c.threadsError}
          onClearFilters={bulk.clearFilters}
          onRetryWorkspaces={() => {
            void c.refetchWorkspaces();
          }}
          onRetryThreads={() => {
            void c.refetchThreads();
          }}
          onResetAttentionFilter={c.clearAttentionOnly}
          workspaceList={
            <SidebarWorkspaceList
              groups={bulk.filteredGroups}
              unmatchedThreads={bulk.filteredUnmatchedThreads}
              collapsedIds={c.collapsedIds}
              visibleUnpinnedLimits={c.visibleUnpinnedLimits}
              attentionOnly={c.attentionOnly}
              activeWorkspaceId={
                c.activeView === "home" ? c.activeWorkspaceId : null
              }
              activeThreadId={c.effectiveActiveThreadId}
              selectionMode={bulk.selectionMode}
              selectedThreadIds={bulk.selectedThreadIds}
              multiSelectedThreadIds={c.multiSelectedThreadIds}
              isMultiSelectMode={c.batchSummary.count > 0}
              availableInstanceIds={c.availableInstanceIds}
              forkingThreadId={c.forkingThreadId}
              exportingThreadId={c.exportingThreadId}
              locale={c.locale}
              platform={c.platform}
              logFilePath={c.logFilePath}
              hostActionsAvailable={c.hostActionsAvailable}
              onToggleCollapse={c.toggleWorkspaceCollapsed}
              onShowMoreThreads={c.handleShowMoreThreads}
              onSelectThread={c.handleSelectThread}
              onToggleThreadSelection={bulk.toggleThreadSelection}
              onManageThreadTags={bulk.openSingleTagDialog}
              onQuickNewThread={c.handleQuickNewThread}
              onReorderWorkspaces={c.handleReorderWorkspaces}
              onRequestRemoveWorkspace={c.handleRequestRemoveWorkspace}
              onRenameThread={c.handleRenameThread}
              onForkThread={c.handleForkThread}
              onTogglePinThread={c.handleTogglePinThread}
              onArchiveThread={c.handleArchiveThread}
              onExportThread={c.handleExportThread}
              onRequestDeleteThread={c.setPendingDeleteThread}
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

      {!bulk.selectionMode && (
        <SidebarBatchActionBar
          selectedCount={c.batchSummary.count}
          archivableCount={c.batchSummary.archivableThreads.length}
          allPinned={c.batchSummary.allPinned}
          unreadCount={c.batchSummary.unreadThreadIds.length}
          busyAction={c.batchBusyAction}
          isMac={isMac}
          onArchive={() => {
            void c.handleBatchArchive();
          }}
          onTogglePin={() => {
            void c.handleBatchTogglePin();
          }}
          onMarkRead={c.handleBatchMarkRead}
          onDelete={c.handleRequestBatchDelete}
          onClear={c.clearSelection}
        />
      )}

      <ShellSidebarFooter
        theme={c.theme}
        onSelectTheme={(nextTheme) => void c.setTheme(nextTheme)}
        settingsActive={false}
        onOpenSettings={() => c.setActiveView("settings")}
        leadingSlot={<SidebarFooterHelpMenu />}
      />

      <SidebarDialogs
        pendingDeleteThread={c.pendingDeleteThread}
        pendingBatchDelete={bulk.pendingBatchDelete ?? c.pendingBatchDelete}
        pendingRemoveWorkspace={c.pendingRemoveWorkspace}
        tagDialogTarget={bulk.tagDialogTarget}
        suggestedTags={bulk.suggestedTagLabels}
        onConfirmDeleteThread={c.handleConfirmDeleteThread}
        onConfirmBatchDeleteThreads={
          bulk.pendingBatchDelete
            ? bulk.handleConfirmBatchDelete
            : c.handleConfirmBatchDelete
        }
        onConfirmRemoveWorkspace={c.handleConfirmRemoveWorkspace}
        onSaveSingleTags={bulk.handleSaveSingleTags}
        onSaveBulkTags={bulk.handleSaveBulkTags}
        onCloseDeleteThread={() => c.setPendingDeleteThread(null)}
        onCloseBatchDelete={
          bulk.pendingBatchDelete
            ? () => bulk.setPendingBatchDelete(null)
            : c.closeBatchDelete
        }
        onCloseRemoveWorkspace={c.closeRemoveWorkspace}
        onCloseTagDialog={() => bulk.setTagDialogTarget(null)}
      />
    </aside>
  );
}
