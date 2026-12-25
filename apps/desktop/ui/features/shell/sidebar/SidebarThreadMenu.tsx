/**
 * Overflow dropdown menu and cursor-anchored right-click context menu for one sidebar thread row.
 * Extracted from `SidebarThreadRow.tsx` to keep both files focused and reuse Pamu overlay wrappers.
 */

import type {
  ForkThreadTarget,
  Thread,
  ThreadExportFormat,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Archive,
  FileCode2,
  FileText,
  FolderGit2,
  FolderOpen,
  GitFork,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppContextMenuContent,
  AppContextMenuItem,
  AppContextMenuSubContent,
  AppContextMenuSubTrigger,
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppDropdownMenuSubContent,
  AppDropdownMenuSubTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import {
  ContextMenuGroup,
  ContextMenuSeparator,
  ContextMenuSub,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ForkAvailability } from "@/features/threads/fork";

export interface SidebarThreadMenuHandlers {
  thread: Thread;
  isPinned: boolean;
  isGitRepo: boolean;
  forkAvailability?: ForkAvailability;
  isForking: boolean;
  onBeginRename: () => void;
  onFork?: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePin: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchive: (thread: Thread) => Promise<void>;
  onExport: (thread: Thread, format: ThreadExportFormat) => Promise<void>;
  onRequestDelete: (thread: Thread) => void;
}

// Renders the Fork menu item or Git-worktree target submenu inside the dropdown menu.
function DropdownForkMenuItem({
  thread,
  isGitRepo,
  forkAvailability,
  isForking,
  onFork,
  onCloseMenu,
}: Pick<
  SidebarThreadMenuHandlers,
  "thread" | "isGitRepo" | "forkAvailability" | "isForking" | "onFork"
> & { onCloseMenu: () => void }) {
  const { t } = useTranslation();
  const forkAllowed = forkAvailability?.allowed ?? true;
  if (!onFork) return null;
  if (isGitRepo && !isForking && forkAllowed) {
    return (
      <DropdownMenuSub>
        <AppDropdownMenuSubTrigger
          data-testid="sidebar-fork-submenu-trigger"
          className="gap-2 px-2 py-1.5"
        >
          <GitFork className="size-3.5" />
          <span>{t("sidebar.forkThread")}</span>
        </AppDropdownMenuSubTrigger>
        <AppDropdownMenuSubContent
          data-testid="sidebar-fork-submenu"
          className="w-60"
        >
          <AppDropdownMenuItem
            data-testid="sidebar-fork-current-root"
            onClick={() => {
              onCloseMenu();
              void onFork(thread, "current_root");
            }}
            className="gap-2 px-2 py-1.5"
          >
            <FolderOpen className="size-3.5 shrink-0" />
            <span>{t("thread.forkTargetCurrentRoot")}</span>
          </AppDropdownMenuItem>
          <AppDropdownMenuItem
            data-testid="sidebar-fork-new-worktree"
            onClick={() => {
              onCloseMenu();
              void onFork(thread, "new_worktree");
            }}
            className="gap-2 px-2 py-1.5"
          >
            <FolderGit2 className="size-3.5 shrink-0" />
            <span>{t("thread.forkTargetNewWorktree")}</span>
          </AppDropdownMenuItem>
        </AppDropdownMenuSubContent>
      </DropdownMenuSub>
    );
  }

  return (
    <AppDropdownMenuItem
      data-testid="sidebar-fork-thread"
      disabled={isForking || !forkAllowed}
      title={
        forkAvailability?.disabledReasonKey
          ? t(forkAvailability.disabledReasonKey)
          : undefined
      }
      onClick={() => {
        if (isForking || !forkAllowed) return;
        onCloseMenu();
        void onFork(thread, "current_root");
      }}
      className="gap-2 px-2 py-1.5"
    >
      {isForking ? (
        <AppSpinner className="size-3.5" />
      ) : (
        <GitFork className="size-3.5" />
      )}
      <span>
        {isForking ? t("sidebar.forkThreadCreating") : t("sidebar.forkThread")}
      </span>
    </AppDropdownMenuItem>
  );
}

// Renders the Fork menu item or Git-worktree target submenu inside the context menu.
function ContextForkMenuItem({
  thread,
  isGitRepo,
  forkAvailability,
  isForking,
  onFork,
}: Pick<
  SidebarThreadMenuHandlers,
  "thread" | "isGitRepo" | "forkAvailability" | "isForking" | "onFork"
>) {
  const { t } = useTranslation();
  const forkAllowed = forkAvailability?.allowed ?? true;
  if (!onFork) return null;
  if (isGitRepo && !isForking && forkAllowed) {
    return (
      <ContextMenuSub>
        <AppContextMenuSubTrigger className="gap-2 px-2 py-1.5">
          <GitFork className="size-3.5" />
          <span>{t("sidebar.forkThread")}</span>
        </AppContextMenuSubTrigger>
        <AppContextMenuSubContent className="w-60">
          <AppContextMenuItem
            onClick={() => void onFork(thread, "current_root")}
            className="gap-2 px-2 py-1.5"
          >
            <FolderOpen className="size-3.5 shrink-0" />
            <span>{t("thread.forkTargetCurrentRoot")}</span>
          </AppContextMenuItem>
          <AppContextMenuItem
            onClick={() => void onFork(thread, "new_worktree")}
            className="gap-2 px-2 py-1.5"
          >
            <FolderGit2 className="size-3.5 shrink-0" />
            <span>{t("thread.forkTargetNewWorktree")}</span>
          </AppContextMenuItem>
        </AppContextMenuSubContent>
      </ContextMenuSub>
    );
  }

  return (
    <AppContextMenuItem
      disabled={isForking || !forkAllowed}
      onClick={() => {
        if (isForking || !forkAllowed) return;
        void onFork(thread, "current_root");
      }}
      className="gap-2 px-2 py-1.5"
    >
      {isForking ? (
        <AppSpinner className="size-3.5" />
      ) : (
        <GitFork className="size-3.5" />
      )}
      <span>
        {isForking ? t("sidebar.forkThreadCreating") : t("sidebar.forkThread")}
      </span>
    </AppContextMenuItem>
  );
}

// Renders the cursor-anchored right-click context menu matching the thread overflow menu.
export function SidebarThreadContextMenuContent({
  thread,
  isPinned,
  isGitRepo,
  forkAvailability,
  isForking,
  onBeginRename,
  onFork,
  onTogglePin,
  onArchive,
  onExport,
  onRequestDelete,
}: SidebarThreadMenuHandlers) {
  const { t } = useTranslation();
  return (
    <AppContextMenuContent className="w-48">
      <ContextMenuGroup>
        <AppContextMenuItem
          onClick={onBeginRename}
          className="gap-2 px-2 py-1.5"
        >
          <Pencil className="size-3.5" />
          <span>{t("sidebar.renameThread")}</span>
        </AppContextMenuItem>
        <ContextForkMenuItem
          thread={thread}
          isGitRepo={isGitRepo}
          forkAvailability={forkAvailability}
          isForking={isForking}
          onFork={onFork}
        />
        <AppContextMenuItem
          onClick={() => void onTogglePin(thread, !isPinned)}
          className="gap-2 px-2 py-1.5"
        >
          {isPinned ? (
            <>
              <PinOff className="size-3.5" />
              <span>{t("sidebar.unpinThread")}</span>
            </>
          ) : (
            <>
              <Pin className="size-3.5" />
              <span>{t("sidebar.pinThread")}</span>
            </>
          )}
        </AppContextMenuItem>
        <AppContextMenuItem
          onClick={() => void onArchive(thread)}
          className="gap-2 px-2 py-1.5"
        >
          <Archive className="size-3.5" />
          <span>{t("sidebar.archiveThread")}</span>
        </AppContextMenuItem>
      </ContextMenuGroup>

      <ContextMenuSeparator />

      <ContextMenuGroup>
        <AppContextMenuItem
          onClick={() => void onExport(thread, "markdown")}
          className="gap-2 px-2 py-1.5"
        >
          <FileText className="size-3.5" />
          <span>{t("sidebar.exportMarkdown")}</span>
        </AppContextMenuItem>
        <AppContextMenuItem
          onClick={() => void onExport(thread, "json")}
          className="gap-2 px-2 py-1.5"
        >
          <FileCode2 className="size-3.5" />
          <span>{t("sidebar.exportJson")}</span>
        </AppContextMenuItem>
      </ContextMenuGroup>

      <ContextMenuSeparator />

      <ContextMenuGroup>
        <AppContextMenuItem
          variant="destructive"
          onClick={() => onRequestDelete(thread)}
          className="gap-2 px-2 py-1.5"
        >
          <Trash2 className="size-3.5" />
          <span>{t("sidebar.deleteThread")}</span>
        </AppContextMenuItem>
      </ContextMenuGroup>
    </AppContextMenuContent>
  );
}

// Renders the overflow `···` dropdown action menu for a sidebar thread row.
export function SidebarThreadActionMenu({
  thread,
  isPinned,
  menuOpen,
  onMenuOpenChange,
  isGitRepo,
  forkAvailability,
  isForking,
  onBeginRename,
  onFork,
  onTogglePin,
  onArchive,
  onExport,
  onRequestDelete,
}: SidebarThreadMenuHandlers & {
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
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
            aria-label={t("sidebar.threadMoreActions")}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "absolute right-0 text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100",
              menuOpen
                ? "opacity-100"
                : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100",
            )}
          />
        }
      >
        <MoreHorizontal className="size-3.5" />
      </DropdownMenuTrigger>

      <AppDropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={4}
        className="w-48"
      >
        <DropdownMenuGroup>
          <AppDropdownMenuItem
            onClick={onBeginRename}
            className="gap-2 px-2 py-1.5"
          >
            <Pencil className="size-3.5" />
            <span>{t("sidebar.renameThread")}</span>
          </AppDropdownMenuItem>
          <DropdownForkMenuItem
            thread={thread}
            isGitRepo={isGitRepo}
            forkAvailability={forkAvailability}
            isForking={isForking}
            onFork={onFork}
            onCloseMenu={() => onMenuOpenChange(false)}
          />
          <AppDropdownMenuItem
            onClick={() => void onTogglePin(thread, !isPinned)}
            className="gap-2 px-2 py-1.5"
          >
            {isPinned ? (
              <>
                <PinOff className="size-3.5" />
                <span>{t("sidebar.unpinThread")}</span>
              </>
            ) : (
              <>
                <Pin className="size-3.5" />
                <span>{t("sidebar.pinThread")}</span>
              </>
            )}
          </AppDropdownMenuItem>
          <AppDropdownMenuItem
            onClick={() => void onArchive(thread)}
            className="gap-2 px-2 py-1.5"
          >
            <Archive className="size-3.5" />
            <span>{t("sidebar.archiveThread")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <AppDropdownMenuItem
            data-testid="sidebar-export-markdown"
            onClick={() => void onExport(thread, "markdown")}
            className="gap-2 px-2 py-1.5"
          >
            <FileText className="size-3.5" />
            <span>{t("sidebar.exportMarkdown")}</span>
          </AppDropdownMenuItem>
          <AppDropdownMenuItem
            data-testid="sidebar-export-json"
            onClick={() => void onExport(thread, "json")}
            className="gap-2 px-2 py-1.5"
          >
            <FileCode2 className="size-3.5" />
            <span>{t("sidebar.exportJson")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <AppDropdownMenuItem
            variant="destructive"
            onClick={() => onRequestDelete(thread)}
            className="gap-2 px-2 py-1.5"
          >
            <Trash2 className="size-3.5" />
            <span>{t("sidebar.deleteThread")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
