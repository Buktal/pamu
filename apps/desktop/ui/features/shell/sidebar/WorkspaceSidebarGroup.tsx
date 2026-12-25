/**
 * Renders one workspace folder header and its paginated list of active threads inside the left sidebar.
 * Always displays all pinned threads first plus recent unpinned items with incremental "Show more" expansion.
 */

import type {
  ForkThreadTarget,
  Thread,
  ThreadExportFormat,
  Workspace,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  ChevronRight,
  Download,
  FolderGit2,
  FolderOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
  SlidersHorizontal,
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
  canRemoveWorkspace,
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
} from "@/features/workspace/workspaceUtils";
import { SidebarThreadRow } from "./SidebarThreadRow";

export interface WorkspaceSidebarGroupProps {
  workspace: Workspace;
  threads: Thread[];
  activeThreadId: string | null;
  isSelectedWorkspace: boolean;
  isCollapsed: boolean;
  hasArchivedThreads: boolean;
  locale: string;
  hostActionsAvailable: boolean;
  onToggleCollapse: () => void;
  onSelectThread: (thread: Thread) => void;
  onQuickNewThread: () => void;
  onEditDefaults?: () => void;
  onImportNativeSessions?: () => void;
  onManageWorktrees?: () => void;
  onRelocate: () => void;
  onRemoveEmpty: () => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onForkThread?: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  resolveForkAvailability?: (thread: Thread) => ForkAvailability;
  forkingThreadId?: string | null;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread: (thread: Thread, format: ThreadExportFormat) => Promise<void>;
  onRequestDeleteThread: (thread: Thread) => void;
}

interface WorkspaceActionFlags {
  showEditDefaults: boolean;
  showImportNativeSessions: boolean;
  showManageWorktrees: boolean;
  showRemoveEmpty: boolean;
}

// Renders the workspace header right-click context menu matching the overflow actions menu.
function WorkspaceContextMenuContent({
  flags,
  onEditDefaults,
  onImportNativeSessions,
  onManageWorktrees,
  onRemoveEmpty,
}: {
  flags: WorkspaceActionFlags;
  onEditDefaults?: () => void;
  onImportNativeSessions?: () => void;
  onManageWorktrees?: () => void;
  onRemoveEmpty: () => void;
}) {
  const { t } = useTranslation();
  const hasPrimary =
    flags.showEditDefaults ||
    flags.showImportNativeSessions ||
    flags.showManageWorktrees;
  return (
    <AppContextMenuContent className="w-52">
      <ContextMenuGroup>
        {flags.showEditDefaults && (
          <AppContextMenuItem
            data-testid="workspace-context-defaults"
            onClick={() => onEditDefaults?.()}
          >
            <SlidersHorizontal />
            <span>{t("sidebar.workspaceDefaults")}</span>
          </AppContextMenuItem>
        )}
        {flags.showImportNativeSessions && (
          <AppContextMenuItem
            data-testid="workspace-context-import-native-sessions"
            onClick={() => onImportNativeSessions?.()}
          >
            <Download />
            <span>{t("sessionImport.entryAction")}</span>
          </AppContextMenuItem>
        )}
        {flags.showManageWorktrees && (
          <AppContextMenuItem
            data-testid="workspace-context-manage-worktrees"
            onClick={() => onManageWorktrees?.()}
          >
            <FolderGit2 />
            <span>{t("sidebar.manageWorktrees")}</span>
          </AppContextMenuItem>
        )}
        {hasPrimary && flags.showRemoveEmpty && <ContextMenuSeparator />}
        {flags.showRemoveEmpty && (
          <AppContextMenuItem
            variant="destructive"
            data-testid="workspace-context-remove-workspace"
            onClick={onRemoveEmpty}
          >
            <Trash2 />
            <span>{t("sidebar.removeWorkspace")}</span>
          </AppContextMenuItem>
        )}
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
  onEditDefaults,
  onImportNativeSessions,
  onManageWorktrees,
  onRemoveEmpty,
}: {
  flags: WorkspaceActionFlags;
  alwaysVisible?: boolean;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onEditDefaults?: () => void;
  onImportNativeSessions?: () => void;
  onManageWorktrees?: () => void;
  onRemoveEmpty: () => void;
}) {
  const { t } = useTranslation();
  const hasPrimary =
    flags.showEditDefaults ||
    flags.showImportNativeSessions ||
    flags.showManageWorktrees;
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
                : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
            )}
          />
        }
      >
        <MoreHorizontal className="size-3.5" />
      </DropdownMenuTrigger>
      <AppDropdownMenuContent align="end" sideOffset={4}>
        <DropdownMenuGroup>
          {flags.showEditDefaults && (
            <AppDropdownMenuItem
              data-testid="workspace-menu-defaults"
              onClick={() => {
                onMenuOpenChange(false);
                onEditDefaults?.();
              }}
            >
              <SlidersHorizontal />
              <span>{t("sidebar.workspaceDefaults")}</span>
            </AppDropdownMenuItem>
          )}
          {flags.showImportNativeSessions && (
            <AppDropdownMenuItem
              data-testid="workspace-menu-import-native-sessions"
              onClick={() => {
                onMenuOpenChange(false);
                onImportNativeSessions?.();
              }}
            >
              <Download />
              <span>{t("sessionImport.entryAction")}</span>
            </AppDropdownMenuItem>
          )}
          {flags.showManageWorktrees && (
            <AppDropdownMenuItem
              data-testid="workspace-menu-manage-worktrees"
              onClick={() => {
                onMenuOpenChange(false);
                onManageWorktrees?.();
              }}
            >
              <FolderGit2 />
              <span>{t("sidebar.manageWorktrees")}</span>
            </AppDropdownMenuItem>
          )}
          {hasPrimary && flags.showRemoveEmpty && <DropdownMenuSeparator />}
          {flags.showRemoveEmpty && (
            <AppDropdownMenuItem
              variant="destructive"
              data-testid="workspace-menu-remove-workspace"
              onClick={() => {
                onMenuOpenChange(false);
                onRemoveEmpty();
              }}
            >
              <Trash2 />
              <span>{t("sidebar.removeWorkspace")}</span>
            </AppDropdownMenuItem>
          )}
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
  hasArchivedThreads,
  locale,
  hostActionsAvailable,
  onToggleCollapse,
  onSelectThread,
  onQuickNewThread,
  onEditDefaults,
  onImportNativeSessions,
  onManageWorktrees,
  onRelocate,
  onRemoveEmpty,
  onRenameThread,
  onForkThread,
  resolveForkAvailability,
  forkingThreadId = null,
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
    showEditDefaults: Boolean(onEditDefaults),
    showImportNativeSessions:
      workspace.available && Boolean(onImportNativeSessions),
    showManageWorktrees:
      workspace.available && workspace.isGitRepo && Boolean(onManageWorktrees),
    showRemoveEmpty: canRemoveWorkspace(threads.length, hasArchivedThreads),
  };
  const showOverflowMenu =
    flags.showEditDefaults ||
    flags.showImportNativeSessions ||
    flags.showManageWorktrees ||
    flags.showRemoveEmpty;

  const headerRow = (
    <div
      className={cn(
        "group mx-2 flex h-8 min-w-0 items-center justify-between gap-1 rounded-lg pr-1 transition-colors hover:bg-sidebar-accent",
        isSelectedWorkspace && "bg-selected",
      )}
    >
      <CollapsibleTrigger
        render={
          <Pressable
            type="button"
            title={workspace.path}
            className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-1.5 pr-1 text-left text-base font-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150 motion-reduce:transition-none",
            !isCollapsed && "rotate-90",
          )}
        />
        {workspace.available ? (
          <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <AlertTriangle className="size-4 shrink-0 text-warning-surface-foreground" />
        )}
        <span className="truncate">{workspace.name}</span>
      </CollapsibleTrigger>

      <div className="flex shrink-0 items-center gap-0.5">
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
            className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-40 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            <Plus className="size-3.5" />
          </Button>
        )}
        {showOverflowMenu && (
          <WorkspaceOverflowMenu
            flags={flags}
            alwaysVisible={!workspace.available}
            menuOpen={menuOpen}
            onMenuOpenChange={setMenuOpen}
            onEditDefaults={onEditDefaults}
            onImportNativeSessions={onImportNativeSessions}
            onManageWorktrees={onManageWorktrees}
            onRemoveEmpty={onRemoveEmpty}
          />
        )}
      </div>
    </div>
  );

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={onToggleCollapse}
      className="flex flex-col gap-0.5"
    >
      {showOverflowMenu ? (
        <ContextMenu>
          <ContextMenuTrigger render={headerRow} />
          <WorkspaceContextMenuContent
            flags={flags}
            onEditDefaults={onEditDefaults}
            onImportNativeSessions={onImportNativeSessions}
            onManageWorktrees={onManageWorktrees}
            onRemoveEmpty={onRemoveEmpty}
          />
        </ContextMenu>
      ) : (
        headerRow
      )}

      <SmoothCollapsibleContent innerClassName="flex flex-col gap-0.5 px-2 pt-1">
        {visible.length === 0 ? (
          <span className="px-8.5 py-2 text-base text-subtle-foreground">
            {t("sidebar.noThreadsInWorkspace")}
          </span>
        ) : (
          <>
            {visible.map((thread) => (
              <SidebarThreadRow
                key={thread.id}
                thread={thread}
                isSelected={activeThreadId === thread.id}
                isGitRepo={workspace.isGitRepo}
                forkAvailability={resolveForkAvailability?.(thread)}
                isForking={forkingThreadId === thread.id}
                locale={locale}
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
                className="ml-8.5 h-auto justify-start p-0 py-1 text-base font-normal text-subtle-foreground hover:bg-transparent hover:text-foreground"
              >
                {t("sidebar.showMoreThreads", { count: remainingCount })}
              </Button>
            )}
          </>
        )}
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}
