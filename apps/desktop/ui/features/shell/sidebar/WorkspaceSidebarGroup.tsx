/**
 * Renders one workspace folder header and its paginated list of active threads inside the left sidebar.
 * Always displays all pinned threads first plus recent unpinned items with incremental "Show more" expansion.
 */

import type {
  ForkThreadTarget,
  HostPlatform,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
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
import type { ForkAvailability } from "@/features/threads/fork";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
  type WorkspaceDropPosition,
} from "@/features/workspace/workspaceUtils";
import { SidebarThreadRow } from "./SidebarThreadRow";

export interface WorkspaceSidebarGroupProps {
  workspace: Workspace;
  threads: Thread[];
  activeThreadId: string | null;
  isSelectedWorkspace: boolean;
  isCollapsed: boolean;
  locale: string;
  nowMs?: number;
  platform?: HostPlatform;
  logFilePath?: string | null;
  hostActionsAvailable: boolean;
  onToggleCollapse: () => void;
  onSelectThread: (thread: Thread) => void;
  onQuickNewThread: () => void;
  onManageWorktrees?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  isDragging?: boolean;
  dropPosition?: WorkspaceDropPosition | null;
  onRelocate: () => void;
  onRequestRemove: () => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onForkThread?: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  resolveForkAvailability?: (thread: Thread) => ForkAvailability;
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

// Renders the workspace header right-click context menu matching the overflow actions menu.
function WorkspaceContextMenuContent({
  flags,
  onManageWorktrees,
  onMoveUp,
  onMoveDown,
  onRelocate,
  onRequestRemove,
}: {
  flags: WorkspaceActionFlags;
  onManageWorktrees?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRelocate: () => void;
  onRequestRemove: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AppContextMenuContent className="min-w-52">
      <ContextMenuGroup>
        {flags.showRelocate && (
          <>
            <AppContextMenuItem
              disabled={!flags.hostActionsAvailable}
              data-testid="workspace-context-relocate"
              onClick={onRelocate}
            >
              <RefreshCw className="text-muted-foreground" />
              <span>{t("sidebar.relocateWorkspace")}</span>
            </AppContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        {flags.showManageWorktrees && (
          <>
            <AppContextMenuItem
              data-testid="workspace-context-manage-worktrees"
              onClick={() => onManageWorktrees?.()}
            >
              <FolderGit2 className="text-muted-foreground" />
              <span>{t("sidebar.manageWorktrees")}</span>
            </AppContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        {flags.showReorderActions && (
          <>
            <AppContextMenuItem
              disabled={!flags.canMoveUp}
              data-testid="workspace-context-move-up"
              onClick={() => onMoveUp?.()}
            >
              <ArrowUp className="text-muted-foreground" />
              <span>{t("sidebar.moveWorkspaceUp")}</span>
            </AppContextMenuItem>
            <AppContextMenuItem
              disabled={!flags.canMoveDown}
              data-testid="workspace-context-move-down"
              onClick={() => onMoveDown?.()}
            >
              <ArrowDown className="text-muted-foreground" />
              <span>{t("sidebar.moveWorkspaceDown")}</span>
            </AppContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        <AppContextMenuItem
          variant="destructive"
          data-testid="workspace-context-remove-workspace"
          onClick={onRequestRemove}
        >
          <Trash2 />
          <span>{t("sidebar.removeWorkspace")}</span>
        </AppContextMenuItem>
      </ContextMenuGroup>
    </AppContextMenuContent>
  );
}

// Renders the workspace header overflow dropdown menu button and its action items.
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
  onManageWorktrees?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRelocate: () => void;
  onRequestRemove: () => void;
}) {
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
      <AppDropdownMenuContent align="end" sideOffset={4}>
        <DropdownMenuGroup>
          {flags.showRelocate && (
            <>
              <AppDropdownMenuItem
                disabled={!flags.hostActionsAvailable}
                data-testid="workspace-menu-relocate"
                onClick={() => {
                  onMenuOpenChange(false);
                  onRelocate();
                }}
              >
                <RefreshCw className="text-muted-foreground" />
                <span>{t("sidebar.relocateWorkspace")}</span>
              </AppDropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {flags.showManageWorktrees && (
            <>
              <AppDropdownMenuItem
                data-testid="workspace-menu-manage-worktrees"
                onClick={() => {
                  onMenuOpenChange(false);
                  onManageWorktrees?.();
                }}
              >
                <FolderGit2 className="text-muted-foreground" />
                <span>{t("sidebar.manageWorktrees")}</span>
              </AppDropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {flags.showReorderActions && (
            <>
              <AppDropdownMenuItem
                disabled={!flags.canMoveUp}
                data-testid="workspace-menu-move-up"
                onClick={() => {
                  onMenuOpenChange(false);
                  onMoveUp?.();
                }}
              >
                <ArrowUp className="text-muted-foreground" />
                <span>{t("sidebar.moveWorkspaceUp")}</span>
              </AppDropdownMenuItem>
              <AppDropdownMenuItem
                disabled={!flags.canMoveDown}
                data-testid="workspace-menu-move-down"
                onClick={() => {
                  onMenuOpenChange(false);
                  onMoveDown?.();
                }}
              >
                <ArrowDown className="text-muted-foreground" />
                <span>{t("sidebar.moveWorkspaceDown")}</span>
              </AppDropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <AppDropdownMenuItem
            variant="destructive"
            data-testid="workspace-menu-remove-workspace"
            onClick={() => {
              onMenuOpenChange(false);
              onRequestRemove();
            }}
          >
            <Trash2 />
            <span>{t("sidebar.removeWorkspace")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Renders one workspace folder group with its pinned/recent threads and batched expansion button.
export function WorkspaceSidebarGroup({
  workspace,
  threads,
  activeThreadId,
  isSelectedWorkspace,
  isCollapsed,
  locale,
  nowMs,
  platform = "windows",
  logFilePath = null,
  hostActionsAvailable,
  onToggleCollapse,
  onSelectThread,
  onQuickNewThread,
  onManageWorktrees,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  isDragging = false,
  dropPosition = null,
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
  const [visibleUnpinnedLimit, setVisibleUnpinnedLimit] = useState(
    DEFAULT_VISIBLE_UNPINNED_THREADS,
  );
  const [menuOpen, setMenuOpen] = useState(false);

  const { visible, remainingCount } = sliceVisibleWorkspaceThreads(
    threads,
    visibleUnpinnedLimit,
    false,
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
            className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 pr-1 text-left text-base font-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

      <div
        data-workspace-action-control="true"
        className="flex shrink-0 items-center gap-0.5"
      >
        {!workspace.available ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!hostActionsAvailable}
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
          onMenuOpenChange={setMenuOpen}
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
    <Collapsible
      open={!isCollapsed}
      onOpenChange={onToggleCollapse}
      data-workspace-group-id={workspace.id}
      className={cn(
        "relative flex flex-col gap-0.5 transition-opacity",
        isDragging && "opacity-50",
      )}
    >
      {dropPosition === "before" && (
        <div
          aria-hidden="true"
          data-testid="workspace-drop-indicator"
          data-drop-position="before"
          className="pointer-events-none absolute -top-1.5 right-2.5 left-3.5 h-0.5 rounded-full bg-primary"
        />
      )}
      <ContextMenu>
        <ContextMenuTrigger render={headerRow} />
        <WorkspaceContextMenuContent
          flags={flags}
          onManageWorktrees={onManageWorktrees}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          onRelocate={onRelocate}
          onRequestRemove={onRequestRemove}
        />
      </ContextMenu>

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
                isSelected={activeThreadId === thread.id}
                platform={platform}
                logFilePath={logFilePath}
                hostActionsAvailable={hostActionsAvailable}
                workspaceAvailable={
                  workspace.available && thread.executionRootAvailable
                }
                isGitRepo={workspace.isGitRepo}
                forkAvailability={resolveForkAvailability?.(thread)}
                isForking={forkingThreadId === thread.id}
                isExporting={exportingThreadId === thread.id}
                locale={locale}
                nowMs={nowMs}
                onSelect={() => onSelectThread(thread)}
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
                onClick={() =>
                  setVisibleUnpinnedLimit(
                    (prev) => prev + SHOW_MORE_THREADS_STEP,
                  )
                }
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
  );
}
