/**
 * Renders one managed worktree row inside `ManagedWorktreesDialog`.
 * Presents `<repo> · <bucket>`, status/anomaly badges, branch or detached HEAD, full path with copy
 * and reveal actions, associated thread navigation (single direct jump or multi-thread dropdown),
 * quick "New thread here", missing-record prune, safe remove trigger, and inline structured errors.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeThreadRef,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Check,
  ChevronDown,
  Copy,
  FolderOpen,
  GitBranch,
  Plus,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import type { WorktreeRowError } from "./managedWorktreesDialogStore";
import {
  formatManagedWorktreeLabel,
  isWorktreePrunable,
  isWorktreeRemovable,
  isWorktreeUsableForNewThread,
  worktreeBlockerTranslationKey,
} from "./worktreeManageModel";

export interface WorktreeManageRowProps {
  worktree: ManagedWorktreeInfo;
  error?: WorktreeRowError;
  pruning: boolean;
  busy: boolean;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
}

// Renders health, dirty, locked, and submodule badges for one managed worktree row.
function WorktreeStatusBadges({ worktree }: { worktree: ManagedWorktreeInfo }) {
  const { t } = useTranslation();
  const dirty = worktree.dirty;

  return (
    <>
      {worktree.health === "creating" && (
        <StatusBadge
          tone="info"
          data-testid="worktree-badge-creating"
          className="gap-1"
        >
          <Spinner className="size-3" />
          <span>{t("worktreeManage.badgeCreating")}</span>
        </StatusBadge>
      )}
      {worktree.health === "crash_leftover" && (
        <StatusBadge
          tone="destructive"
          data-testid="worktree-badge-crash-leftover"
        >
          {t("worktreeManage.badgeCrashLeftover")}
        </StatusBadge>
      )}
      {worktree.health === "orphan" && (
        <StatusBadge tone="neutral" data-testid="worktree-badge-orphan">
          {t("worktreeManage.badgeOrphan")}
        </StatusBadge>
      )}
      {worktree.health === "missing" && (
        <StatusBadge tone="warning" data-testid="worktree-badge-missing">
          {t("worktreeManage.badgeMissing")}
        </StatusBadge>
      )}
      {dirty?.isDirty && (
        <StatusBadge
          tone="warning"
          data-testid="worktree-badge-dirty"
          title={t("worktreeManage.dirtyBreakdown", {
            staged: dirty.stagedCount,
            unstaged: dirty.unstagedCount,
            untracked: dirty.untrackedCount,
          })}
        >
          {t("worktreeManage.badgeDirty", { count: dirty.totalCount })}
        </StatusBadge>
      )}
      {worktree.locked && (
        <StatusBadge
          tone="warning"
          data-testid="worktree-badge-locked"
          title={worktree.lockReason ?? undefined}
        >
          {t("worktreeManage.badgeLocked")}
        </StatusBadge>
      )}
      {worktree.hasSubmodules && (
        <StatusBadge tone="neutral" data-testid="worktree-badge-submodules">
          {t("worktreeManage.badgeSubmodules")}
        </StatusBadge>
      )}
    </>
  );
}

// Renders single-thread direct open button or multi-thread dropdown menu distinguishing archived threads.
function AssociatedThreadsAction({
  threads,
  onOpenThread,
}: {
  threads: readonly ManagedWorktreeThreadRef[];
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
}) {
  const { t } = useTranslation();
  if (threads.length === 0) return null;

  if (threads.length === 1) {
    const [only] = threads;
    if (!only) return null;
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="managed-worktree-open-thread"
        title={only.title ?? t("worktreeManage.untitledThread")}
        onClick={() => onOpenThread(only)}
        className="rounded-lg"
      >
        {t("worktreeManage.openThread")}
      </Button>
    );
  }

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="managed-worktree-open-thread"
            className="rounded-lg"
          />
        }
      >
        <span>
          {t("worktreeManage.openThreadsCount", { count: threads.length })}
        </span>
        <ChevronDown data-icon="inline-end" />
      </DropdownMenuTrigger>
      <AppDropdownMenuContent align="end" className="max-w-72">
        <DropdownMenuGroup>
          {threads.map((item) => (
            <AppDropdownMenuItem
              key={item.threadId}
              data-testid="managed-worktree-thread-item"
              onClick={() => onOpenThread(item)}
              className="flex items-center justify-between gap-2"
            >
              <span className="min-w-0 flex-1 truncate">
                {item.title ?? t("worktreeManage.untitledThread")}
              </span>
              {item.archived && (
                <span className="shrink-0 text-xs text-subtle-foreground">
                  {t("worktreeManage.archivedTag")}
                </span>
              )}
            </AppDropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Renders the left metadata column (title, badges, branch, path, dirty summary, thread note, and inline errors).
function WorktreeRowMetadata({
  worktree,
  displayPath,
  error,
}: {
  worktree: ManagedWorktreeInfo;
  displayPath: string;
  error?: WorktreeRowError;
}) {
  const { t } = useTranslation();
  const branchLabel = worktree.branch
    ? worktree.branch
    : worktree.headOid
      ? t("worktreeManage.detachedHead", { sha: worktree.headOid.slice(0, 7) })
      : null;
  const dirty = worktree.dirty;

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="min-w-0 break-all text-base font-medium text-foreground">
          {formatManagedWorktreeLabel(worktree)}
        </span>
        <WorktreeStatusBadges worktree={worktree} />
      </div>

      {branchLabel && (
        <div className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate font-mono">{branchLabel}</span>
        </div>
      )}

      <span
        title={displayPath}
        className="block truncate font-mono text-xs text-subtle-foreground"
      >
        {truncatePathMiddle(displayPath, 54)}
      </span>

      {dirty?.isDirty && (
        <span className="text-xs text-muted-foreground">
          {t("worktreeManage.dirtyBreakdown", {
            staged: dirty.stagedCount,
            unstaged: dirty.unstagedCount,
            untracked: dirty.untrackedCount,
          })}
        </span>
      )}

      {worktree.threads.length === 0 && (
        <span
          data-testid="managed-worktree-no-threads"
          className="text-xs text-subtle-foreground"
        >
          {t("worktreeManage.noThreads")}
        </span>
      )}

      {error && (
        <div
          role="alert"
          data-testid="managed-worktree-row-error"
          className="mt-1 flex flex-col gap-0.5 text-xs text-destructive"
        >
          <span>{error.message}</span>
          {error.blockers.length > 0 && (
            <ul className="list-disc pl-4 text-muted-foreground">
              {error.blockers.map((blocker) => (
                <li key={blocker.kind}>
                  {t(worktreeBlockerTranslationKey(blocker.kind), {
                    count: blocker.count,
                  })}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// Renders one compact icon-only tooltip action button inside a managed worktree row.
function WorktreeRowIconButton({
  testId,
  label,
  disabled = false,
  destructive = false,
  onClick,
  icon,
}: {
  testId: string;
  label: string;
  disabled?: boolean;
  destructive?: boolean;
  onClick: () => void;
  icon: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={testId}
            disabled={disabled}
            aria-label={label}
            onClick={onClick}
            className={cn(
              "rounded-lg text-muted-foreground",
              destructive ? "hover:text-destructive" : "hover:text-foreground",
            )}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <span className="text-xs">{label}</span>
      </TooltipContent>
    </Tooltip>
  );
}

// Renders the right-side action controls (thread jump, new thread, copy, reveal, prune, remove).
function WorktreeRowActions({
  worktree,
  displayPath,
  copied,
  pruning,
  busy,
  onCopyPath,
  onOpenThread,
  onStartThreadInWorktree,
  onRevealPath,
  onRequestRemove,
  onPrune,
}: {
  worktree: ManagedWorktreeInfo;
  displayPath: string;
  copied: boolean;
  pruning: boolean;
  busy: boolean;
  onCopyPath: (path: string) => void;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1">
      <AssociatedThreadsAction
        threads={worktree.threads}
        onOpenThread={onOpenThread}
      />

      {isWorktreeUsableForNewThread(worktree) && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="managed-worktree-new-thread"
                disabled={busy}
                onClick={() => onStartThreadInWorktree(worktree)}
                className="rounded-lg"
              />
            }
          >
            <Plus data-icon="inline-start" />
            <span>{t("worktreeManage.newThreadInWorktree")}</span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-xs">
              {t("worktreeManage.newThreadInWorktreeTooltip")}
            </span>
          </TooltipContent>
        </Tooltip>
      )}

      <WorktreeRowIconButton
        testId="managed-worktree-copy-path"
        label={
          copied ? t("worktreeManage.copiedPath") : t("worktreeManage.copyPath")
        }
        onClick={() => onCopyPath(displayPath)}
        icon={
          copied ? (
            <Check className="size-3.5 text-success" />
          ) : (
            <Copy className="size-3.5" />
          )
        }
      />

      {worktree.health !== "missing" && (
        <WorktreeRowIconButton
          testId="managed-worktree-reveal"
          label={t("worktreeManage.revealInFileManager")}
          onClick={() => onRevealPath(worktree)}
          icon={<FolderOpen className="size-3.5" />}
        />
      )}

      {isWorktreePrunable(worktree) && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="managed-worktree-prune"
          disabled={busy}
          onClick={() => onPrune(worktree)}
          className="rounded-lg"
        >
          {pruning ? <Spinner className="size-3.5" /> : null}
          <span>
            {pruning
              ? t("worktreeManage.pruningAction")
              : t("worktreeManage.pruneAction")}
          </span>
        </Button>
      )}

      {isWorktreeRemovable(worktree) && (
        <WorktreeRowIconButton
          testId="managed-worktree-remove"
          label={t("worktreeManage.removeAction")}
          disabled={busy}
          destructive
          onClick={() => onRequestRemove(worktree)}
          icon={<Trash2 className="size-3.5" />}
        />
      )}
    </div>
  );
}

// Renders one managed worktree row with metadata, status badges, actions, and inline error feedback.
export function WorktreeManageRow(props: WorktreeManageRowProps) {
  const [copied, copyPath] = useCopyFeedback();
  const displayPath = props.worktree.executionPath || props.worktree.path;

  return (
    <li
      data-testid="managed-worktree-row"
      data-path={props.worktree.path}
      data-health={props.worktree.health}
      className="flex min-w-0 flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-start sm:gap-3"
    >
      <WorktreeRowMetadata
        worktree={props.worktree}
        displayPath={displayPath}
        error={props.error}
      />
      <WorktreeRowActions
        worktree={props.worktree}
        displayPath={displayPath}
        copied={copied}
        pruning={props.pruning}
        busy={props.busy}
        onCopyPath={(path) => void copyPath(path)}
        onOpenThread={props.onOpenThread}
        onStartThreadInWorktree={props.onStartThreadInWorktree}
        onRevealPath={props.onRevealPath}
        onRequestRemove={props.onRequestRemove}
        onPrune={props.onPrune}
      />
    </li>
  );
}
