/**
 * Renders one workspace folder header and its paginated list of active threads inside the left sidebar.
 * Always displays all pinned threads first plus recent unpinned items with incremental "Show more" expansion.
 */

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type {
  ForkThreadTarget,
  HostPlatform,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderOpen,
  GripVertical,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Fragment, type MouseEvent, memo, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "@/components/motion";
import {
  AppContextMenuContent,
  AppContextMenuItem,
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  ContextMenu,
  ContextMenuGroup,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  ForkAvailability,
  ForkThreadOptions,
} from "@/features/threads/fork";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
} from "@/features/workspace/workspaceUtils";
import { SidebarThreadRow } from "./SidebarThreadRow";

export interface WorkspaceSidebarGroupProps {
  workspace: Workspace;
  threads: Thread[];
  activeThreadId: string | null;
  selectionMode?: boolean;
  selectedThreadIds?: ReadonlySet<string>;
  multiSelectedThreadIds?: ReadonlySet<string>;
  isMultiSelectMode?: boolean;
  isSelectedWorkspace: boolean;
  isCollapsed: boolean;
  showAllThreads?: boolean;
  visibleUnpinnedLimit?: number;
  onShowMore?: (workspaceId: string) => void;
  locale: string;
  platform?: HostPlatform;
  logFilePath?: string | null;
  hostActionsAvailable: boolean;
  onToggleCollapse: (workspaceId: string) => void;
  onSelectThread: (
    thread: Thread,
    workspaceId: string,
    event?: MouseEvent<HTMLButtonElement>,
  ) => void;
  onToggleThreadSelection?: (thread: Thread, shiftKey: boolean) => void;
  onManageThreadTags?: (thread: Thread) => void;
  onQuickNewThread: (workspace: Workspace) => void;
  onManageWorktrees?: (workspaceId: string) => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: (workspaceId: string) => void;
  onMoveDown?: (workspaceId: string) => void;
  onRelocate: (workspaceId: string) => void;
  onRequestRemove: (workspace: Workspace) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onForkThread?: (
    thread: Thread,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => Promise<void>;
  resolveForkAvailability?: (
    thread: Thread,
    workspace: Workspace,
  ) => ForkAvailability;
  forkingThreadId?: string | null;
  exportingThreadId?: string | null;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread?: (thread: Thread, format: ThreadExportFormat) => void;
  onRequestDeleteThread: (thread: Thread) => void;
}

interface WorkspaceActionFlags {
  showManageWorktrees: boolean;
  showRelocate: boolean;
  showReorderActions: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  hostActionsAvailable: boolean;
}

interface WorkspaceMenuItemDescriptor {
  id: string;
  testIdSuffix: string;
  label: string;
  icon: typeof RefreshCw;
  disabled?: boolean;
  variant?: "destructive";
  onSelect: () => void;
}

interface WorkspaceMenuHandlers {
  onManageWorktrees?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRelocate: () => void;
  onRequestRemove: () => void;
}

// Builds the single-source grouped menu item descriptors shared by context and overflow menus.
function buildWorkspaceMenuGroups(
  flags: WorkspaceActionFlags,
  handlers: WorkspaceMenuHandlers,
  t: TFunction,
): WorkspaceMenuItemDescriptor[][] {
  const groups: WorkspaceMenuItemDescriptor[][] = [];
  if (flags.showRelocate) {
    groups.push([
      {
        id: "relocate",
        testIdSuffix: "relocate",
        label: t("sidebar.relocateWorkspace"),
        icon: RefreshCw,
        disabled: !flags.hostActionsAvailable,
        onSelect: handlers.onRelocate,
      },
    ]);
  }
  if (flags.showManageWorktrees) {
    groups.push([
      {
        id: "manage-worktrees",
        testIdSuffix: "manage-worktrees",
        label: t("sidebar.manageWorktrees"),
        icon: FolderGit2,
        onSelect: () => handlers.onManageWorktrees?.(),
      },
    ]);
  }
  if (flags.showReorderActions) {
    groups.push([
      {
        id: "move-up",
        testIdSuffix: "move-up",
        label: t("sidebar.moveWorkspaceUp"),
        icon: ArrowUp,
        disabled: !flags.canMoveUp,
        onSelect: () => handlers.onMoveUp?.(),
      },
      {
        id: "move-down",
        testIdSuffix: "move-down",
        label: t("sidebar.moveWorkspaceDown"),
        icon: ArrowDown,
        disabled: !flags.canMoveDown,
        onSelect: () => handlers.onMoveDown?.(),
      },
    ]);
  }
  groups.push([
    {
      id: "remove-workspace",
      testIdSuffix: "remove-workspace",
      label: t("sidebar.removeWorkspace"),
      icon: Trash2,
      variant: "destructive",
      onSelect: handlers.onRequestRemove,
    },
  ]);
  return groups;
}

// Renders the workspace header right-click context menu from shared menu descriptors.
function WorkspaceContextMenuContent({
  flags,
  onManageWorktrees,
  onMoveUp,
  onMoveDown,
  onRelocate,
  onRequestRemove,
}: {
  flags: WorkspaceActionFlags;
} & WorkspaceMenuHandlers) {
  const { t } = useTranslation();
  const groups = buildWorkspaceMenuGroups(
    flags,
    { onManageWorktrees, onMoveUp, onMoveDown, onRelocate, onRequestRemove },
    t,
  );
  return (
    <AppContextMenuContent className="min-w-52">
      <ContextMenuGroup>
        {groups.map((group, groupIndex) => (
          <Fragment key={group[0]?.id ?? groupIndex}>
            {groupIndex > 0 && <ContextMenuSeparator />}
            {group.map((item) => {
              const Icon = item.icon;
              return (
                <AppContextMenuItem
                  key={item.id}
                  variant={item.variant}
                  disabled={item.disabled}
                  data-testid={`workspace-context-${item.testIdSuffix}`}
                  onClick={item.onSelect}
                >
                  <Icon
                    className={
                      item.variant === "destructive"
                        ? undefined
                        : "text-muted-foreground"
                    }
                  />
                  <span>{item.label}</span>
                </AppContextMenuItem>
              );
            })}
          </Fragment>
        ))}
      </ContextMenuGroup>
    </AppContextMenuContent>
  );
}

// Lazily builds and renders the workspace overflow dropdown menu items only while open.
function WorkspaceOverflowMenuContent({
  flags,
  onMenuOpenChange,
  onManageWorktrees,
  onMoveUp,
  onMoveDown,
  onRelocate,
  onRequestRemove,
}: {
  flags: WorkspaceActionFlags;
  onMenuOpenChange: (open: boolean) => void;
} & WorkspaceMenuHandlers) {
  const { t } = useTranslation();
  const groups = buildWorkspaceMenuGroups(
    flags,
    { onManageWorktrees, onMoveUp, onMoveDown, onRelocate, onRequestRemove },
    t,
  );
  return (
    <AppDropdownMenuContent align="end" sideOffset={4}>
      <DropdownMenuGroup>
        {groups.map((group, groupIndex) => (
          <Fragment key={group[0]?.id ?? groupIndex}>
            {groupIndex > 0 && <DropdownMenuSeparator />}
            {group.map((item) => {
              const Icon = item.icon;
              return (
                <AppDropdownMenuItem
                  key={item.id}
                  variant={item.variant}
                  disabled={item.disabled}
                  data-testid={`workspace-menu-${item.testIdSuffix}`}
                  onClick={() => {
                    onMenuOpenChange(false);
                    item.onSelect();
                  }}
                >
                  <Icon
                    className={
                      item.variant === "destructive"
                        ? undefined
                        : "text-muted-foreground"
                    }
                  />
                  <span>{item.label}</span>
                </AppDropdownMenuItem>
              );
            })}
          </Fragment>
        ))}
      </DropdownMenuGroup>
    </AppDropdownMenuContent>
  );
}

// Renders the workspace header overflow dropdown menu button and lazily mounts its shared action items.
function WorkspaceOverflowMenu({
  flags,
  alwaysVisible = false,
  menuOpen,
  onMenuOpenChange,
  onManageWorktrees,
  onMoveUp,
  onMoveDown,
  onRelocate,
  onRequestRemove,
}: {
  flags: WorkspaceActionFlags;
  alwaysVisible?: boolean;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
} & WorkspaceMenuHandlers) {
  const { t } = useTranslation();
  return (
    <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="workspace-more-actions"
            aria-label={t("sidebar.workspaceMoreActions")}
            title={t("sidebar.workspaceMoreActions")}
            className={cn(
              "text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100",
              alwaysVisible || menuOpen
                ? "opacity-100"
                : "opacity-0 group-hover/workspace:opacity-100 group-has-[:focus-visible]/workspace:opacity-100",
            )}
          />
        }
      >
        <MoreHorizontal className="size-3.5" />
      </DropdownMenuTrigger>
      {menuOpen ? (
        <WorkspaceOverflowMenuContent
          flags={flags}
          onMenuOpenChange={onMenuOpenChange}
          onManageWorktrees={onManageWorktrees}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          onRelocate={onRelocate}
          onRequestRemove={onRequestRemove}
        />
      ) : null}
    </DropdownMenu>
  );
}

interface WorkspaceGroupHeaderRowProps {
  workspace: Workspace;
  isSelectedWorkspace: boolean;
  isCollapsed: boolean;
  dragEnabled: boolean;
  attributes: ReturnType<typeof useSortable>["attributes"];
  listeners: ReturnType<typeof useSortable>["listeners"];
  setActivatorNodeRef: ReturnType<typeof useSortable>["setActivatorNodeRef"];
  flags: WorkspaceActionFlags;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onQuickNewThread: () => void;
  onManageWorktrees?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRelocate: () => void;
  onRequestRemove: () => void;
}

// Renders the sortable workspace folder header row with drag activator, actions, and context menu.
function WorkspaceGroupHeaderRow({
  workspace,
  isSelectedWorkspace,
  isCollapsed,
  dragEnabled,
  attributes,
  listeners,
  setActivatorNodeRef,
  flags,
  menuOpen,
  onMenuOpenChange,
  onQuickNewThread,
  onManageWorktrees,
  onMoveUp,
  onMoveDown,
  onRelocate,
  onRequestRemove,
}: WorkspaceGroupHeaderRowProps) {
  const { t } = useTranslation();
  const [contextMenuOpen, setContextMenuOpen] = useState(false);

  const headerRow = (
    <div
      data-workspace-drag-handle={workspace.id}
      className={cn(
        "group/workspace mr-1.5 ml-2.5 flex h-8 min-w-0 items-center justify-between gap-1 rounded-lg pr-1.5 transition-colors hover:bg-sidebar-accent",
        isSelectedWorkspace && "bg-selected",
      )}
    >
      <CollapsibleTrigger
        render={
          <Pressable
            type="button"
            title={workspace.path}
            onMouseDown={
              dragEnabled && listeners?.onMouseDown
                ? (event) => listeners.onMouseDown?.(event)
                : undefined
            }
            onTouchStart={
              dragEnabled && listeners?.onTouchStart
                ? (event) => listeners.onTouchStart?.(event)
                : undefined
            }
            className={cn(
              "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 pr-1 text-left text-base font-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              dragEnabled && "touch-none",
            )}
          />
        }
      >
        {workspace.available ? (
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center"
          >
            {isCollapsed ? (
              <Folder className="size-4 text-muted-foreground group-hover/workspace:hidden" />
            ) : (
              <FolderOpen className="size-4 text-muted-foreground group-hover/workspace:hidden" />
            )}
            <ChevronRight
              className={cn(
                "hidden size-3.5 text-subtle-foreground transition-transform duration-150 group-hover/workspace:block motion-reduce:transition-none",
                !isCollapsed && "rotate-90",
              )}
            />
          </span>
        ) : (
          <AlertTriangle className="size-4 shrink-0 text-warning-surface-foreground" />
        )}
        <span className="truncate">{workspace.name}</span>
      </CollapsibleTrigger>

      {dragEnabled && (
        <Button
          ref={setActivatorNodeRef}
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("sidebar.reorderWorkspaceHandle", {
            name: workspace.name,
          })}
          {...attributes}
          {...listeners}
          className="pointer-events-none w-0 shrink-0 touch-none overflow-hidden px-0 text-subtle-foreground opacity-0 transition-[width,opacity] motion-reduce:transition-none after:inset-0 hover:text-foreground focus-visible:pointer-events-auto focus-visible:w-5 focus-visible:overflow-visible focus-visible:opacity-100 group-hover/workspace:pointer-events-auto group-hover/workspace:w-5 group-hover/workspace:overflow-visible group-hover/workspace:opacity-100 group-has-[:focus-visible]/workspace:pointer-events-auto group-has-[:focus-visible]/workspace:w-5 group-has-[:focus-visible]/workspace:overflow-visible group-has-[:focus-visible]/workspace:opacity-100"
        >
          <GripVertical className="size-3.5" />
        </Button>
      )}

      <div
        data-workspace-action-control="true"
        className="flex shrink-0 items-center gap-0.5"
      >
        {!workspace.available ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!flags.hostActionsAvailable}
            title={t("sidebar.relocateWorkspace")}
            onClick={onRelocate}
            className="gap-1 rounded-md px-1.5 font-medium text-warning-surface-foreground hover:text-warning-surface-foreground"
          >
            <RefreshCw />
            <span>{t("sidebar.workspaceMissing")}</span>
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("sidebar.newThreadInWorkspace", {
              name: workspace.name,
            })}
            title={t("sidebar.newThreadInWorkspace", {
              name: workspace.name,
            })}
            onClick={onQuickNewThread}
            className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-40 group-hover/workspace:opacity-100 group-has-[:focus-visible]/workspace:opacity-100"
          >
            <Plus className="size-3.5" />
          </Button>
        )}
        <WorkspaceOverflowMenu
          flags={flags}
          alwaysVisible={!workspace.available}
          menuOpen={menuOpen}
          onMenuOpenChange={onMenuOpenChange}
          onManageWorktrees={onManageWorktrees}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          onRelocate={onRelocate}
          onRequestRemove={onRequestRemove}
        />
      </div>
    </div>
  );

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
      <ContextMenuTrigger render={headerRow} />
      {contextMenuOpen ? (
        <WorkspaceContextMenuContent
          flags={flags}
          onManageWorktrees={onManageWorktrees}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          onRelocate={onRelocate}
          onRequestRemove={onRequestRemove}
        />
      ) : null}
    </ContextMenu>
  );
}

// Renders one workspace folder group with its pinned/recent threads and batched expansion button.
export const WorkspaceSidebarGroup = memo(function WorkspaceSidebarGroup({
  workspace,
  threads,
  activeThreadId,
  selectionMode = false,
  selectedThreadIds,
  multiSelectedThreadIds,
  isMultiSelectMode = false,
  isSelectedWorkspace,
  isCollapsed,
  showAllThreads = false,
  visibleUnpinnedLimit: controlledVisibleLimit,
  onShowMore,
  locale,
  platform = "windows",
  logFilePath = null,
  hostActionsAvailable,
  onToggleCollapse,
  onSelectThread,
  onToggleThreadSelection,
  onManageThreadTags,
  onQuickNewThread,
  onManageWorktrees,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  onRelocate,
  onRequestRemove,
  onRenameThread,
  onForkThread,
  resolveForkAvailability,
  forkingThreadId = null,
  exportingThreadId = null,
  onTogglePinThread,
  onArchiveThread,
  onExportThread,
  onRequestDeleteThread,
}: WorkspaceSidebarGroupProps) {
  const { t } = useTranslation();
  const [uncontrolledVisibleLimit, setUncontrolledVisibleLimit] = useState(
    DEFAULT_VISIBLE_UNPINNED_THREADS,
  );
  const [menuOpen, setMenuOpen] = useState(false);

  const visibleUnpinnedLimit =
    controlledVisibleLimit ?? uncontrolledVisibleLimit;
  const handleSelectRow = useCallback(
    (thread: Thread, event?: MouseEvent<HTMLButtonElement>) =>
      onSelectThread(thread, workspace.id, event),
    [onSelectThread, workspace.id],
  );
  const handleShowMoreClick = useCallback(() => {
    if (onShowMore) {
      onShowMore(workspace.id);
      return;
    }
    setUncontrolledVisibleLimit((prev) => prev + SHOW_MORE_THREADS_STEP);
  }, [onShowMore, workspace.id]);

  const { visible, remainingCount } = sliceVisibleWorkspaceThreads(
    threads,
    visibleUnpinnedLimit,
    showAllThreads,
  );
  const flags: WorkspaceActionFlags = {
    showManageWorktrees:
      workspace.available && workspace.isGitRepo && Boolean(onManageWorktrees),
    showRelocate: !workspace.available,
    showReorderActions:
      (canMoveUp || canMoveDown) && Boolean(onMoveUp || onMoveDown),
    canMoveUp,
    canMoveDown,
    hostActionsAvailable,
  };
  const dragEnabled = canMoveUp || canMoveDown;
  const {
    active,
    activeIndex,
    attributes,
    index,
    isDragging,
    isOver,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({
    id: workspace.id,
    disabled: !dragEnabled,
  });
  const dropPosition =
    isOver && active && !isDragging && activeIndex >= 0
      ? activeIndex < index
        ? "after"
        : "before"
      : null;

  return (
    <div
      ref={setNodeRef}
      data-workspace-group-id={workspace.id}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      className={cn(
        "relative",
        dropPosition !== null && "z-20",
        isDragging && "z-10 opacity-50",
      )}
    >
      <Collapsible
        open={!isCollapsed}
        onOpenChange={() => onToggleCollapse(workspace.id)}
        className="flex flex-col gap-0.5"
      >
        {dropPosition === "before" && (
          <div
            aria-hidden="true"
            data-testid="workspace-drop-indicator"
            data-drop-position="before"
            className="pointer-events-none absolute -top-1.5 right-2.5 left-3.5 h-0.5 rounded-full bg-primary"
          />
        )}
        <WorkspaceGroupHeaderRow
          workspace={workspace}
          isSelectedWorkspace={isSelectedWorkspace}
          isCollapsed={isCollapsed}
          dragEnabled={dragEnabled}
          attributes={attributes}
          listeners={listeners}
          setActivatorNodeRef={setActivatorNodeRef}
          flags={flags}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
          onQuickNewThread={() => onQuickNewThread(workspace)}
          onManageWorktrees={
            onManageWorktrees
              ? () => onManageWorktrees(workspace.id)
              : undefined
          }
          onMoveUp={onMoveUp ? () => onMoveUp(workspace.id) : undefined}
          onMoveDown={onMoveDown ? () => onMoveDown(workspace.id) : undefined}
          onRelocate={() => onRelocate(workspace.id)}
          onRequestRemove={() => onRequestRemove(workspace)}
        />

        <SmoothCollapsibleContent innerClassName="flex flex-col gap-0.5 pt-1 pr-1.5 pl-2.5">
          {visible.length === 0 ? (
            <span className="pl-8.5 pr-2 py-1.5 text-sm text-subtle-foreground">
              {t("sidebar.noThreadsInWorkspace")}
            </span>
          ) : (
            <>
              {visible.map((thread) => (
                <SidebarThreadRow
                  key={thread.id}
                  thread={thread}
                  workspace={workspace}
                  isSelected={activeThreadId === thread.id}
                  selectionMode={selectionMode}
                  isMultiSelected={Boolean(
                    selectionMode
                      ? selectedThreadIds?.has(thread.id)
                      : multiSelectedThreadIds?.has(thread.id),
                  )}
                  isMultiSelectMode={isMultiSelectMode}
                  platform={platform}
                  logFilePath={logFilePath}
                  hostActionsAvailable={hostActionsAvailable}
                  workspaceAvailable={
                    workspace.available && thread.executionRootAvailable
                  }
                  isGitRepo={workspace.isGitRepo}
                  resolveForkAvailability={resolveForkAvailability}
                  isForking={forkingThreadId === thread.id}
                  isExporting={exportingThreadId === thread.id}
                  locale={locale}
                  onSelect={handleSelectRow}
                  onToggleMultiSelect={onToggleThreadSelection}
                  onManageTags={onManageThreadTags}
                  onRename={onRenameThread}
                  onFork={onForkThread}
                  onTogglePin={onTogglePinThread}
                  onArchive={onArchiveThread}
                  onExport={onExportThread}
                  onRequestDelete={onRequestDeleteThread}
                />
              ))}

              {remainingCount > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={handleShowMoreClick}
                  className="ml-8.5 h-auto justify-start p-0 py-1 text-sm font-normal text-subtle-foreground hover:bg-transparent hover:text-foreground"
                >
                  {t("sidebar.showMoreThreads", { count: remainingCount })}
                </Button>
              )}
            </>
          )}
        </SmoothCollapsibleContent>
        {dropPosition === "after" && (
          <div
            aria-hidden="true"
            data-testid="workspace-drop-indicator"
            data-drop-position="after"
            className="pointer-events-none absolute right-2.5 -bottom-1.5 left-3.5 h-0.5 rounded-full bg-primary"
          />
        )}
      </Collapsible>
    </div>
  );
});
