/**
 * Restrained Sidebar and TitleBar Worktree indicators and detail popovers:
 * - `SidebarWorktreeIndicator`: subtle `GitBranch` icon in narrow sidebar rows with hover card
 *   showing Worktree label, branch, and full execution root path.
 * - `TitleBarWorkspaceBadge`: `Folder` (main) / `FolderGit2` (worktree) trigger opening a crisp
 *   popover with Worktree label, full execution root path, branch, Copy path, Reveal in file manager,
 *   and Manage Worktrees… action.
 */

import type { Thread } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  Check,
  Copy,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Settings2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { revealWorkspacePath } from "@/agent/shell";
import { Button, Pressable } from "@/components/Button";
import {
  AppHoverCardContent,
  AppPopoverContent,
  AppTooltipContent,
  HoverCard,
  HoverCardTrigger,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { formatWorktreeLabel } from "@/features/workspace/worktreeShared";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  normalizeWorktreePath,
  resolveThreadExecutionPath,
  truncatePathMiddle,
} from "@/lib/executionRoot";
import { appToast, useWorkbenchSyncStore } from "@/state";

// Renders the structured hover-card body shown when hovering a Worktree indicator in the sidebar.
export function WorktreeHoverCardBody({ thread }: { thread: Thread }) {
  const { t } = useTranslation();
  const worktreePath = normalizeWorktreePath(thread.worktreePath);
  const label = formatWorktreeLabel(worktreePath);
  const executionPath = resolveThreadExecutionPath(thread);
  const missing = worktreePath !== null && !thread.executionRootAvailable;

  return (
    <div className="flex max-w-72 flex-col gap-1.5 py-0.5 text-left">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium">
          <FolderGit2 className="size-3.5 shrink-0" />
          <span className="truncate font-mono">
            {label ?? t("worktreeFlow.popoverWorktreeBadge")}
          </span>
        </span>
        {missing && (
          <span className="shrink-0 text-xs text-warning-surface-foreground">
            {t("worktreeFlow.popoverMissingBadge")}
          </span>
        )}
      </div>

      {thread.worktreeBranch && (
        <div className="flex items-center gap-1.5 text-xs">
          <GitBranch className="size-3 shrink-0" />
          <span className="truncate font-mono">{thread.worktreeBranch}</span>
        </div>
      )}

      <span
        title={executionPath}
        className="truncate font-mono text-xs opacity-80"
      >
        {truncatePathMiddle(executionPath, 50)}
      </span>
    </div>
  );
}

// Renders a single restrained `GitBranch` icon in a sidebar thread row with a detailed hover card.
export function SidebarWorktreeIndicator({
  thread,
  className,
}: {
  thread: Thread;
  className?: string;
}) {
  const { t } = useTranslation();
  const worktreePath = normalizeWorktreePath(thread.worktreePath);
  if (!worktreePath) return null;

  const missing = !thread.executionRootAvailable;
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={120}
        closeDelay={80}
        render={
          <Pressable
            type="button"
            data-testid="sidebar-worktree-indicator"
            aria-label={
              missing
                ? t("worktreeFlow.sidebarMissingIndicatorAria")
                : t("worktreeFlow.sidebarIndicatorAria")
            }
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "relative inline-flex size-4 shrink-0 cursor-default items-center justify-center rounded-sm after:absolute after:-inset-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              missing
                ? "text-warning-surface-foreground"
                : "text-subtle-foreground",
              className,
            )}
          />
        }
      >
        <GitBranch className="size-3" />
      </HoverCardTrigger>
      <AppHoverCardContent
        side="right"
        sideOffset={8}
        className="w-auto max-w-72 p-2.5"
      >
        <WorktreeHoverCardBody thread={thread} />
      </AppHoverCardContent>
    </HoverCard>
  );
}

export interface WorktreeInfoPopoverBodyProps {
  workspaceId: string | null;
  workspaceName: string;
  executionPath: string;
  worktreePath: string | null;
  gitBranch: string | null;
  available: boolean;
  isGitRepo: boolean;
  hostActionsAvailable: boolean;
  copied: boolean;
  onCopyPath: () => void;
  onRevealPath: () => void;
  onManageWorktrees: () => void;
}

// Renders Copy, Reveal in file manager, and Manage Worktrees actions at the bottom of the info popover.
function WorktreeInfoPopoverActions({
  workspaceId,
  available,
  isGitRepo,
  hostActionsAvailable,
  copied,
  onCopyPath,
  onRevealPath,
  onManageWorktrees,
}: Pick<
  WorktreeInfoPopoverBodyProps,
  | "workspaceId"
  | "available"
  | "isGitRepo"
  | "hostActionsAvailable"
  | "copied"
  | "onCopyPath"
  | "onRevealPath"
  | "onManageWorktrees"
>) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-1.5 border-t border-border-subtle pt-2.5">
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="worktree-popover-copy"
          onClick={onCopyPath}
          className="gap-1.5"
        >
          {copied ? <Check /> : <Copy />}
          <span>
            {copied
              ? t("worktreeFlow.popoverPathCopied")
              : t("worktreeFlow.popoverCopyPath")}
          </span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="worktree-popover-reveal"
          disabled={!available || !hostActionsAvailable || !workspaceId}
          onClick={onRevealPath}
          className="gap-1.5"
        >
          <FolderOpen />
          <span>{t("worktreeFlow.popoverRevealInManager")}</span>
        </Button>
      </div>

      {isGitRepo && workspaceId && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                data-testid="worktree-popover-manage"
                aria-label={t("worktreeFlow.popoverManageWorktrees")}
                onClick={onManageWorktrees}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              />
            }
          >
            <Settings2 />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">
              {t("worktreeFlow.popoverManageWorktrees")}
            </span>
          </AppTooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

// Renders the popover content inspecting execution root path, branch, copy/reveal, and Manage Worktrees actions.
export function WorktreeInfoPopoverBody(props: WorktreeInfoPopoverBodyProps) {
  const { t } = useTranslation();
  const isWorktree = normalizeWorktreePath(props.worktreePath) !== null;
  const worktreeLabel = formatWorktreeLabel(props.worktreePath);

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {isWorktree ? (
            <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <Folder className="size-4 shrink-0 text-muted-foreground" />
          )}
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium text-foreground">
              {isWorktree && worktreeLabel
                ? worktreeLabel
                : props.workspaceName}
            </span>
            <span className="text-xs text-muted-foreground">
              {isWorktree
                ? t("worktreeFlow.popoverWorktreeBadge")
                : t("worktreeFlow.popoverMainBadge")}
            </span>
          </div>
        </div>

        {!props.available && (
          <StatusBadge tone="warning" className="shrink-0 gap-1">
            <AlertTriangle className="size-3" />
            <span>{t("worktreeFlow.popoverMissingBadge")}</span>
          </StatusBadge>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-subtle-foreground">
          {t("worktreeFlow.popoverPathLabel")}
        </span>
        <div
          title={props.executionPath}
          className="truncate rounded-lg bg-surface-recessed px-2.5 py-1.5 font-mono text-xs text-foreground select-text"
        >
          {truncatePathMiddle(props.executionPath, 54)}
        </div>
      </div>

      {(props.gitBranch || isWorktree) && (
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-subtle-foreground">
            {t("worktreeFlow.popoverBranchLabel")}
          </span>
          <span className="inline-flex min-w-0 items-center gap-1 font-mono text-foreground">
            <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
            <span className="truncate">
              {props.gitBranch ?? t("worktreeFlow.popoverBranchUnknown")}
            </span>
          </span>
        </div>
      )}

      <WorktreeInfoPopoverActions
        workspaceId={props.workspaceId}
        available={props.available}
        isGitRepo={props.isGitRepo}
        hostActionsAvailable={props.hostActionsAvailable}
        copied={props.copied}
        onCopyPath={props.onCopyPath}
        onRevealPath={props.onRevealPath}
        onManageWorktrees={props.onManageWorktrees}
      />
    </div>
  );
}

export interface TitleBarWorkspaceBadgeProps {
  workspaceId: string | null;
  workspaceName: string;
  executionPath: string;
  worktreePath: string | null;
  gitBranch: string | null;
  showFallbackBranch?: boolean;
  embedded?: boolean;
  available: boolean;
  isGitRepo: boolean;
  hostActionsAvailable: boolean;
  onOpenManageWorktrees?: (workspaceId: string) => void;
}

// Renders the compact TitleBar button trigger switching between Folder and FolderGit2 icons.
function TitleBarWorkspaceTrigger({
  workspaceName,
  gitBranch,
  showFallbackBranch,
  embedded,
  available,
  isWorktree,
  tooltipText,
}: {
  workspaceName: string;
  gitBranch: string | null;
  showFallbackBranch: boolean;
  embedded: boolean;
  available: boolean;
  isWorktree: boolean;
  tooltipText: string;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex min-w-0 items-center">
            <PopoverTrigger
              render={
                <Pressable
                  type="button"
                  data-testid="titlebar-workspace-badge"
                  data-worktree={isWorktree ? "true" : "false"}
                  aria-label={t("worktreeFlow.titlebarWorkspaceAria")}
                  className={cn(
                    "inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-xs font-normal text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    embedded
                      ? "h-7 px-2 @max-[480px]/titlebar:px-1.5"
                      : "h-6 rounded-md border border-border-subtle bg-surface px-2 hover:border-border-hover",
                    !available &&
                      (embedded
                        ? "text-warning-surface-foreground"
                        : "border-warning/30 bg-warning-surface text-warning-surface-foreground"),
                  )}
                />
              }
            >
              {isWorktree ? (
                <FolderGit2 className="size-3.5 shrink-0 text-subtle-foreground" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-subtle-foreground" />
              )}
              <span
                className={cn(
                  "truncate text-foreground",
                  embedded
                    ? "max-w-28 @max-[620px]/titlebar:max-w-16 @max-[480px]/titlebar:hidden"
                    : "max-w-44",
                )}
              >
                {workspaceName}
              </span>
              {showFallbackBranch && gitBranch && (
                <>
                  <span
                    className={cn(
                      "text-subtle-foreground",
                      embedded && "@max-[480px]/titlebar:hidden",
                    )}
                  >
                    /
                  </span>
                  <GitBranch className="size-3 shrink-0" />
                  <span
                    className={cn(
                      "truncate font-mono",
                      embedded
                        ? "max-w-32 @max-[620px]/titlebar:max-w-20 @max-[480px]/titlebar:hidden"
                        : "max-w-40",
                    )}
                  >
                    {gitBranch}
                  </span>
                </>
              )}
            </PopoverTrigger>
          </span>
        }
      />
      <AppTooltipContent side="bottom">
        <span className="font-mono text-xs">{tooltipText}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Renders the TitleBar workspace badge switching Folder -> FolderGit2 for Worktrees and hosting the info popover.
export function TitleBarWorkspaceBadge({
  workspaceId,
  workspaceName,
  executionPath,
  worktreePath,
  gitBranch,
  showFallbackBranch = false,
  embedded = false,
  available,
  isGitRepo,
  hostActionsAvailable,
  onOpenManageWorktrees,
}: TitleBarWorkspaceBadgeProps) {
  const [open, setOpen] = useState(false);
  const [copied, copy] = useCopyFeedback();
  const normalizedWorktree = normalizeWorktreePath(worktreePath);
  const isWorktree = normalizedWorktree !== null;
  const worktreeLabel = formatWorktreeLabel(normalizedWorktree);

  const handleRevealPath = () => {
    if (!workspaceId || !available || !hostActionsAvailable) return;
    void revealWorkspacePath({
      workspaceId,
      worktreePath: normalizedWorktree,
      relativePath: "",
    }).catch((error) => {
      appToast.errorFromUnknown(error, "errors.revealPathFailed");
    });
  };

  const handleManageWorktrees = () => {
    if (!workspaceId) return;
    setOpen(false);
    if (onOpenManageWorktrees) {
      onOpenManageWorktrees(workspaceId);
    } else {
      useWorkbenchSyncStore.getState().requestOpenManageWorktrees(workspaceId);
    }
  };

  const tooltipText = isWorktree
    ? [worktreeLabel, gitBranch, executionPath].filter(Boolean).join(" · ")
    : executionPath;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <TitleBarWorkspaceTrigger
        workspaceName={workspaceName}
        gitBranch={gitBranch}
        showFallbackBranch={showFallbackBranch}
        embedded={embedded}
        available={available}
        isWorktree={isWorktree}
        tooltipText={tooltipText}
      />

      <AppPopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        data-testid="titlebar-workspace-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-md"
      >
        <WorktreeInfoPopoverBody
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          executionPath={executionPath}
          worktreePath={normalizedWorktree}
          gitBranch={gitBranch}
          available={available}
          isGitRepo={isGitRepo}
          hostActionsAvailable={hostActionsAvailable}
          copied={copied}
          onCopyPath={() => void copy(executionPath)}
          onRevealPath={handleRevealPath}
          onManageWorktrees={handleManageWorktrees}
        />
      </AppPopoverContent>
    </Popover>
  );
}
