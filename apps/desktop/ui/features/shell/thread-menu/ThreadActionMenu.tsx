/**
 * Single-source thread action menu rendered identically as a TitleBar dropdown menu
 * and as a sidebar right-click context menu.
 */

import type {
  ForkThreadTarget,
  HostPlatform,
  Thread,
  ThreadExportFormat,
} from "@pamu/contracts";
import {
  Archive,
  ArchiveRestore,
  Bug,
  Check,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  FileText,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitFork,
  Hash,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Settings2,
  Tag,
  Trash2,
  Waypoints,
} from "lucide-react";
import type { ComponentType, ReactNode } from "react";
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
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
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
import type {
  ForkAvailability,
  ForkThreadOptions,
} from "@/features/threads/fork";
import {
  isThreadArchiveBlocked,
  resolveRevealInFileManagerKey,
  resolveThreadExecutionPath,
} from "./threadMenuActions";

interface ThreadMenuItemProps {
  children: ReactNode;
  variant?: "default" | "destructive";
  disabled?: boolean;
  title?: string;
  className?: string;
  "data-testid"?: string;
  onClick?: () => void;
}

interface ThreadMenuSubTriggerProps {
  children: ReactNode;
  className?: string;
  "data-testid"?: string;
  disabled?: boolean;
}

export interface ThreadMenuPrimitives {
  Group: ComponentType<{ children: ReactNode }>;
  Item: ComponentType<ThreadMenuItemProps>;
  Separator: ComponentType<Record<string, never>>;
  Sub: ComponentType<{ children: ReactNode }>;
  SubTrigger: ComponentType<ThreadMenuSubTriggerProps>;
  SubContent: ComponentType<{
    children: ReactNode;
    "data-testid"?: string;
  }>;
}

export const DROPDOWN_MENU_PRIMITIVES: ThreadMenuPrimitives = {
  Group: DropdownMenuGroup,
  Item: AppDropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubTrigger: AppDropdownMenuSubTrigger,
  SubContent: AppDropdownMenuSubContent,
};

export const CONTEXT_MENU_PRIMITIVES: ThreadMenuPrimitives = {
  Group: ContextMenuGroup,
  Item: AppContextMenuItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: AppContextMenuSubTrigger,
  SubContent: AppContextMenuSubContent,
};

export interface ThreadActionGitBranchItem {
  name: string;
  isCurrent: boolean;
}

export interface ThreadActionGitBranchMenuConfig {
  currentBranch: string | null;
  branches: readonly ThreadActionGitBranchItem[];
  loading?: boolean;
  disabled?: boolean;
  onLoadBranches?: () => void;
  onSelectBranch: (branchName: string) => void;
  onCreateBranch: () => void;
}

export interface ThreadActionMenuProps {
  thread: Thread;
  liveStatus: Parameters<typeof isThreadArchiveBlocked>[0];
  platform: HostPlatform;
  isGitRepo?: boolean;
  canCarryUncommittedChanges?: boolean;
  forkAvailability?: ForkAvailability;
  isForking?: boolean;
  isExporting?: boolean;
  logFilePath?: string | null;
  hostActionsAvailable?: boolean;
  workspaceAvailable?: boolean;
  onTogglePin?: (thread: Thread, pinned: boolean) => Promise<void>;
  onBeginRename?: () => void;
  onManageTags?: (thread: Thread) => void;
  onFork?: (
    thread: Thread,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => Promise<void>;
  onArchive?: (thread: Thread) => Promise<void>;
  onRestore?: (thread: Thread) => Promise<void>;
  onRevealDirectory: () => void;
  onCopyDirectoryPath: () => void;
  onManageWorktrees?: () => void;
  gitBranchMenu?: ThreadActionGitBranchMenuConfig | null;
  onCopyLogPath: () => void;
  onCopyThreadId: () => void;
  onCopyExternalSession?: () => void;
  onViewTrace?: (thread: Thread) => void;
  onExport?: (thread: Thread, format: ThreadExportFormat) => void;
  onReportBug: () => void;
  onRequestDelete: (thread: Thread) => void;
}

const ITEM_CLASS = "gap-2 px-2 py-1.5";
const MAX_MENU_BRANCHES = 20;

// Renders the Git branch switching submenu for narrow-viewport TitleBar fallback and quick access.
function ThreadGitBranchMenuSub({
  primitives,
  config,
}: {
  primitives: ThreadMenuPrimitives;
  config: ThreadActionGitBranchMenuConfig;
}) {
  const { t } = useTranslation();
  const { Item, Separator, Sub, SubTrigger, SubContent } = primitives;
  const visibleBranches = config.branches.slice(0, MAX_MENU_BRANCHES);

  return (
    <Sub>
      <SubTrigger
        data-testid="thread-menu-switch-branch-sub"
        disabled={config.disabled}
        className={ITEM_CLASS}
      >
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{t("git.branchSwitcherHeading")}</span>
        {config.currentBranch && (
          <span className="ml-auto max-w-24 truncate font-mono text-xs text-subtle-foreground">
            {config.currentBranch}
          </span>
        )}
      </SubTrigger>
      <SubContent data-testid="thread-menu-switch-branch-content">
        {config.loading && visibleBranches.length === 0 ? (
          <Item disabled className={ITEM_CLASS}>
            <AppSpinner className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("git.loadingBranches")}</span>
          </Item>
        ) : visibleBranches.length === 0 ? (
          <Item disabled className={ITEM_CLASS}>
            <span className="text-muted-foreground">
              {t("git.branchListEmpty")}
            </span>
          </Item>
        ) : (
          visibleBranches.map((branch) => (
            <Item
              key={branch.name}
              data-testid={`thread-menu-branch-${branch.name}`}
              disabled={config.disabled}
              onClick={() => config.onSelectBranch(branch.name)}
              className={ITEM_CLASS}
            >
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="max-w-44 truncate font-mono">{branch.name}</span>
              {branch.isCurrent && (
                <Check className="ml-auto size-3.5 shrink-0 text-foreground" />
              )}
            </Item>
          ))
        )}
        <Separator />
        <Item
          data-testid="thread-menu-create-branch"
          disabled={config.disabled}
          onClick={config.onCreateBranch}
          className={ITEM_CLASS}
        >
          <Plus className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("git.createBranchAction")}</span>
        </Item>
      </SubContent>
    </Sub>
  );
}

// Renders the Fork item or Git worktree target submenu using the supplied menu primitives.
function ThreadForkMenuItem({
  primitives,
  thread,
  isGitRepo,
  canCarryUncommittedChanges,
  forkAvailability,
  isForking,
  onFork,
}: {
  primitives: ThreadMenuPrimitives;
  thread: Thread;
  isGitRepo: boolean;
  canCarryUncommittedChanges: boolean;
  forkAvailability?: ForkAvailability;
  isForking: boolean;
  onFork?: (
    thread: Thread,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => Promise<void>;
}) {
  const { t } = useTranslation();
  const forkAllowed = forkAvailability?.allowed ?? true;
  if (!onFork) return null;
  const { Item, Sub, SubTrigger, SubContent } = primitives;

  if (isGitRepo && !isForking && forkAllowed) {
    return (
      <Sub>
        <SubTrigger
          data-testid="sidebar-fork-submenu-trigger"
          className={ITEM_CLASS}
        >
          <GitFork className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.forkThread")}</span>
        </SubTrigger>
        <SubContent data-testid="sidebar-fork-submenu">
          <Item
            data-testid="sidebar-fork-current-root"
            onClick={() => void onFork(thread, "current_root")}
            className={ITEM_CLASS}
          >
            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("thread.forkTargetCurrentRoot")}</span>
          </Item>
          <Item
            data-testid="sidebar-fork-new-worktree"
            onClick={() => void onFork(thread, "new_worktree")}
            className={ITEM_CLASS}
          >
            <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("thread.forkTargetNewWorktree")}</span>
          </Item>
          {canCarryUncommittedChanges && (
            <Item
              data-testid="sidebar-fork-new-worktree-carry"
              onClick={() =>
                void onFork(thread, "new_worktree", {
                  carryUncommittedChanges: true,
                })
              }
              className={ITEM_CLASS}
            >
              <FileDiff className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{t("thread.forkTargetNewWorktreeCarry")}</span>
            </Item>
          )}
        </SubContent>
      </Sub>
    );
  }

  return (
    <Item
      data-testid="sidebar-fork-thread"
      disabled={isForking || !forkAllowed}
      title={
        forkAvailability?.disabledReasonKey
          ? t(forkAvailability.disabledReasonKey)
          : undefined
      }
      onClick={() => {
        if (isForking || !forkAllowed) return;
        void onFork(thread, "current_root");
      }}
      className={ITEM_CLASS}
    >
      {isForking ? (
        <AppSpinner className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <GitFork className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span>
        {isForking ? t("sidebar.forkThreadCreating") : t("sidebar.forkThread")}
      </span>
    </Item>
  );
}

// Renders lifecycle actions (Pin, Rename, Fork, Archive/Restore) for one thread menu.
function ThreadLifecycleMenuGroup({
  primitives,
  props,
}: {
  primitives: ThreadMenuPrimitives;
  props: ThreadActionMenuProps;
}) {
  const { t } = useTranslation();
  const { Group, Item } = primitives;
  const {
    thread,
    liveStatus,
    isGitRepo = false,
    canCarryUncommittedChanges = false,
    forkAvailability,
    isForking = false,
  } = props;
  const isPinned = thread.pinnedAt !== null;
  const isArchived = thread.archivedAt !== null;
  const archiveBlocked = isThreadArchiveBlocked(liveStatus);

  if (isArchived) {
    if (!props.onRestore) return null;
    return (
      <Group>
        <Item
          data-testid="thread-menu-restore"
          onClick={() => void props.onRestore?.(thread)}
          className={ITEM_CLASS}
        >
          <ArchiveRestore className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.restoreThread")}</span>
        </Item>
      </Group>
    );
  }

  return (
    <Group>
      {props.onTogglePin && (
        <Item
          data-testid="thread-menu-pin"
          onClick={() => void props.onTogglePin?.(thread, !isPinned)}
          className={ITEM_CLASS}
        >
          {isPinned ? (
            <>
              <PinOff className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{t("sidebar.unpinThread")}</span>
            </>
          ) : (
            <>
              <Pin className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{t("sidebar.pinThread")}</span>
            </>
          )}
        </Item>
      )}
      {props.onBeginRename && (
        <Item
          data-testid="thread-menu-rename"
          onClick={props.onBeginRename}
          className={ITEM_CLASS}
        >
          <Pencil className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.renameThread")}</span>
        </Item>
      )}
      {props.onManageTags && (
        <Item
          data-testid="thread-menu-tags"
          onClick={() => props.onManageTags?.(thread)}
          className={ITEM_CLASS}
        >
          <Tag className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.editTags")}</span>
        </Item>
      )}
      <ThreadForkMenuItem
        primitives={primitives}
        thread={thread}
        isGitRepo={isGitRepo}
        canCarryUncommittedChanges={canCarryUncommittedChanges}
        forkAvailability={forkAvailability}
        isForking={isForking}
        onFork={props.onFork}
      />
      {props.onArchive && (
        <Item
          data-testid="thread-menu-archive"
          disabled={archiveBlocked}
          title={
            archiveBlocked ? t("sidebar.archiveBlockedRunning") : undefined
          }
          onClick={() => {
            if (archiveBlocked) return;
            void props.onArchive?.(thread);
          }}
          className={ITEM_CLASS}
        >
          <Archive className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.archiveThread")}</span>
        </Item>
      )}
    </Group>
  );
}

// Renders grouped thread action items shared between dropdown and context menu surfaces.
export function ThreadActionMenuItems({
  primitives,
  ...props
}: ThreadActionMenuProps & { primitives: ThreadMenuPrimitives }) {
  const { t } = useTranslation();
  const { Group, Item, Separator, Sub, SubTrigger, SubContent } = primitives;
  const executionPath = resolveThreadExecutionPath(props.thread);
  const canRevealDir = Boolean(
    props.hostActionsAvailable &&
      props.thread.workspaceId &&
      props.workspaceAvailable !== false,
  );
  const hasLogPath = Boolean(props.logFilePath?.trim());
  const isArchived = props.thread.archivedAt !== null;
  const showLifecycleGroup = isArchived
    ? Boolean(props.onRestore)
    : Boolean(
        props.onTogglePin ||
          props.onBeginRename ||
          props.onManageTags ||
          props.onFork ||
          props.onArchive,
      );

  return (
    <>
      {showLifecycleGroup && (
        <>
          <ThreadLifecycleMenuGroup primitives={primitives} props={props} />
          <Separator />
        </>
      )}

      <Group>
        <Item
          data-testid="thread-menu-reveal-dir"
          disabled={!canRevealDir}
          onClick={props.onRevealDirectory}
          className={ITEM_CLASS}
        >
          <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t(resolveRevealInFileManagerKey(props.platform))}</span>
        </Item>
        <Item
          data-testid="thread-menu-copy-dir"
          disabled={!executionPath}
          onClick={props.onCopyDirectoryPath}
          className={ITEM_CLASS}
        >
          <Copy className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.copyDirectoryPath")}</span>
        </Item>
        {props.onManageWorktrees && (
          <Item
            data-testid="thread-menu-manage-worktrees"
            onClick={props.onManageWorktrees}
            className={ITEM_CLASS}
          >
            <Settings2 className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("worktreeFlow.popoverManageWorktrees")}</span>
          </Item>
        )}
        {props.gitBranchMenu && (
          <ThreadGitBranchMenuSub
            primitives={primitives}
            config={props.gitBranchMenu}
          />
        )}
        <Item
          data-testid="thread-menu-copy-log"
          disabled={!hasLogPath}
          onClick={props.onCopyLogPath}
          className={ITEM_CLASS}
        >
          <ScrollText className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.copyLogPath")}</span>
        </Item>
        <Item
          data-testid="thread-menu-copy-id"
          onClick={props.onCopyThreadId}
          className={ITEM_CLASS}
        >
          <Hash className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("sidebar.copyThreadId")}</span>
        </Item>
        {props.onCopyExternalSession && (
          <Item
            data-testid="thread-menu-copy-external-session"
            onClick={props.onCopyExternalSession}
            className={ITEM_CLASS}
          >
            <Hash className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("trace.copyExternalSession")}</span>
          </Item>
        )}
      </Group>

      <Separator />

      <Group>
        {props.onViewTrace && (
          <Item
            data-testid="thread-menu-view-trace"
            onClick={() => props.onViewTrace?.(props.thread)}
            className={ITEM_CLASS}
          >
            <Waypoints className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("sidebar.viewCallTrace")}</span>
          </Item>
        )}
        {props.onExport && (
          <Sub>
            <SubTrigger
              data-testid="thread-menu-export-sub"
              disabled={props.isExporting}
              className={ITEM_CLASS}
            >
              {props.isExporting ? (
                <AppSpinner className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <Download className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span>{t("export.action")}</span>
            </SubTrigger>
            <SubContent>
              <Item
                data-testid="export-format-markdown"
                disabled={props.isExporting}
                onClick={() => props.onExport?.(props.thread, "markdown")}
                className={ITEM_CLASS}
              >
                <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{t("export.markdownOption")}</span>
              </Item>
              <Item
                data-testid="export-format-json"
                disabled={props.isExporting}
                onClick={() => props.onExport?.(props.thread, "json")}
                className={ITEM_CLASS}
              >
                <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{t("export.jsonOption")}</span>
              </Item>
            </SubContent>
          </Sub>
        )}
        <Item
          data-testid="thread-menu-report-bug"
          onClick={props.onReportBug}
          className={ITEM_CLASS}
        >
          <Bug className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t("titlebar.helpMenuReportBug")}</span>
        </Item>
      </Group>

      <Separator />

      <Group>
        <Item
          variant="destructive"
          data-testid="thread-menu-delete"
          onClick={() => props.onRequestDelete(props.thread)}
          className={ITEM_CLASS}
        >
          <Trash2 className="size-3.5 shrink-0" />
          <span>{t("sidebar.deleteThread")}</span>
        </Item>
      </Group>
    </>
  );
}

// Renders the cursor-anchored right-click context menu for a sidebar thread row.
export function ThreadActionContextMenuContent(props: ThreadActionMenuProps) {
  return (
    <AppContextMenuContent>
      <ThreadActionMenuItems primitives={CONTEXT_MENU_PRIMITIVES} {...props} />
    </AppContextMenuContent>
  );
}

// Renders the TitleBar title-adjacent `···` dropdown menu sharing the single-source menu items.
export function ThreadActionDropdownMenu(props: ThreadActionMenuProps) {
  const { t } = useTranslation();
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) {
          props.gitBranchMenu?.onLoadBranches?.();
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="titlebar-thread-actions-trigger"
                  aria-label={t("sidebar.threadMoreActions")}
                  className="shrink-0 text-muted-foreground hover:bg-hover hover:text-foreground data-popup-open:bg-selected data-popup-open:text-foreground"
                />
              }
            />
          }
        >
          <MoreHorizontal className="size-4" />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("sidebar.threadMoreActions")}</span>
        </AppTooltipContent>
      </Tooltip>

      <AppDropdownMenuContent align="start" side="bottom" sideOffset={4}>
        <ThreadActionMenuItems
          primitives={DROPDOWN_MENU_PRIMITIVES}
          {...props}
        />
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
