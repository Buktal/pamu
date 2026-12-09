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
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  FolderGit2,
  FolderOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ForkAvailability } from "@/features/threads";
import {
  canRemoveWorkspace,
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
} from "@/features/workspaces";
import { cn } from "@/lib/utils";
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
  quotaReadOnly: boolean;
  onToggleCollapse: () => void;
  onSelectWorkspace: () => void;
  onSelectThread: (thread: Thread) => void;
  onQuickNewThread: () => void;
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
  quotaReadOnly,
  onToggleCollapse,
  onSelectWorkspace,
  onSelectThread,
  onQuickNewThread,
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
  const showImportNativeSessions =
    workspace.available && Boolean(onImportNativeSessions);
  const showManageWorktrees =
    workspace.available && workspace.isGitRepo && Boolean(onManageWorktrees);
  const showRemoveEmpty = canRemoveWorkspace(
    threads.length,
    hasArchivedThreads,
  );
  const showOverflowMenu =
    showImportNativeSessions || showManageWorktrees || showRemoveEmpty;

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={onToggleCollapse}
      className="flex flex-col gap-0.5"
    >
      <div
        className={cn(
          "group flex h-8 items-center justify-between gap-1 rounded-lg px-1.5 transition-colors hover:bg-sidebar-accent",
          isSelectedWorkspace && "bg-selected",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <CollapsibleTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={workspace.name}
                className="size-5 shrink-0 rounded-sm text-subtle-foreground hover:bg-transparent hover:text-foreground"
              />
            }
          >
            {isCollapsed ? <ChevronRight /> : <ChevronDown />}
          </CollapsibleTrigger>

          <button
            type="button"
            title={workspace.path}
            onClick={onSelectWorkspace}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-ui-control font-medium text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {workspace.available ? (
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <AlertTriangle className="size-3.5 shrink-0 text-warning" />
            )}
            <span className="truncate">{workspace.name}</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {!workspace.available ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!hostActionsAvailable}
              title={t("sidebar.relocateWorkspace")}
              onClick={onRelocate}
              className="gap-1 rounded-md px-1.5 font-medium text-warning hover:text-warning"
            >
              <RefreshCw />
              <span>{t("sidebar.workspaceMissing")}</span>
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={quotaReadOnly}
                aria-label={t("sidebar.newThreadInWorkspace", {
                  name: workspace.name,
                })}
                title={
                  quotaReadOnly
                    ? t("sidebar.newThreadBlockedByQuota")
                    : t("sidebar.newThreadInWorkspace", {
                        name: workspace.name,
                      })
                }
                onClick={onQuickNewThread}
                className="text-subtle-foreground opacity-0 transition-opacity focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-40 group-hover:opacity-100"
              >
                <Plus className="size-3.5" />
              </Button>
              {showOverflowMenu && (
                <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-testid="workspace-more-actions"
                        aria-label={t("sidebar.workspaceMoreActions")}
                        title={t("sidebar.workspaceMoreActions")}
                        className={cn(
                          "text-subtle-foreground transition-opacity focus-visible:opacity-100",
                          menuOpen
                            ? "opacity-100"
                            : "opacity-0 group-hover:opacity-100",
                        )}
                      />
                    }
                  >
                    <MoreHorizontal className="size-3.5" />
                  </DropdownMenuTrigger>
                  <AppDropdownMenuContent align="end" sideOffset={4}>
                    <DropdownMenuGroup>
                      {showImportNativeSessions && (
                        <AppDropdownMenuItem
                          data-testid="workspace-menu-import-native-sessions"
                          onClick={() => {
                            setMenuOpen(false);
                            onImportNativeSessions?.();
                          }}
                        >
                          <Download />
                          <span>{t("sessionImport.entryAction")}</span>
                        </AppDropdownMenuItem>
                      )}
                      {showManageWorktrees && (
                        <AppDropdownMenuItem
                          data-testid="workspace-menu-manage-worktrees"
                          onClick={() => {
                            setMenuOpen(false);
                            onManageWorktrees?.();
                          }}
                        >
                          <FolderGit2 />
                          <span>{t("sidebar.manageWorktrees")}</span>
                        </AppDropdownMenuItem>
                      )}
                      {(showImportNativeSessions || showManageWorktrees) &&
                        showRemoveEmpty && <DropdownMenuSeparator />}
                      {showRemoveEmpty && (
                        <AppDropdownMenuItem
                          variant="destructive"
                          data-testid="workspace-menu-remove-workspace"
                          onClick={() => {
                            setMenuOpen(false);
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
              )}
            </>
          )}
        </div>
      </div>

      <CollapsibleContent className="flex flex-col gap-0.5 pl-5">
        {visible.length === 0 ? (
          <span className="px-2 py-1 text-ui-xs text-subtle-foreground">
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
                className="mt-0.5 h-7 w-full justify-start rounded-lg px-2 font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              >
                {t("sidebar.showMoreThreads", { count: remainingCount })}
              </Button>
            )}
          </>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
