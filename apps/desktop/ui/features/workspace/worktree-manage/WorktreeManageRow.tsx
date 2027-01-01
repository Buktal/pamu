/**
 * Renders one managed worktree row inside `ManagedWorktreesDialog`.
 * Presents `<repo> · <bucket>`, status/anomaly badges, branch or detached HEAD, full path with copy
 * and reveal actions, associated thread navigation (single direct jump or multi-thread dropdown),
 * quick "New thread here", missing-record prune, safe remove trigger, and inline structured errors.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeThreadRef,
  WorktreeMergeStrategy,
} from "@pamu/contracts";
import {
  Check,
  ChevronDown,
  Copy,
  FolderOpen,
  GitBranch,
  GitMerge,
  MoreHorizontal,
  Plus,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useCopyFeedback } from "@/lib/clipboard";
import { truncatePathMiddle } from "@/lib/executionRoot";
import type {
  MergeBackPanelState,
  WorktreeRowError,
} from "./managedWorktreesDialogStore";
import { WorktreeMergeBackPanel } from "./WorktreeMergeBackPanel";
import {
  formatManagedWorktreeLabel,
  isWorktreeMergeable,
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
  mergeBackPanel?: MergeBackPanelState | null;
  merging?: boolean;
  conflictAgentDisabled?: boolean;
  conflictAgentTooltip?: string | null;
  dispatchingConflictToAgent?: boolean;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
  onOpenMergeBack?: (worktree: ManagedWorktreeInfo) => void;
  onCloseMergeBack?: () => void;
  onMergeBackTargetChange?: (branch: string) => void;
  onMergeBackStrategyChange?: (strategy: WorktreeMergeStrategy) => void;
  onMergeBackRemoveAfterChange?: (checked: boolean) => void;
  onResolveMergeBackConflictsWithAgent?: () => void;
  onSubmitMergeBack?: () => void;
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
          <AppSpinner className="size-3" />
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
      {worktree.probePending && (
        <StatusBadge
          tone="neutral"
          data-testid="worktree-badge-probe-pending"
          className="gap-1"
        >
          <AppSpinner className="size-3" />
          <span>{t("worktreeManage.badgeCheckingStatus")}</span>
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
      {worktree.mergedIntoTarget && !worktree.probePending && (
        <StatusBadge tone="success" data-testid="worktree-badge-merged">
          {t("worktreeManage.badgeMerged")}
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

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="min-w-0 truncate text-base font-medium text-foreground">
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
          className="mt-1 flex flex-col gap-0.5 text-xs text-destructive-surface-foreground"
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

// Renders the right-side primary thread actions plus an overflow menu for secondary worktree actions.
function WorktreeRowActions({
  worktree,
  displayPath,
  copied,
  pruning,
  busy,
  mergeBackOpen,
  onCopyPath,
  onOpenThread,
  onStartThreadInWorktree,
  onRevealPath,
  onRequestRemove,
  onPrune,
  onOpenMergeBack,
}: {
  worktree: ManagedWorktreeInfo;
  displayPath: string;
  copied: boolean;
  pruning: boolean;
  busy: boolean;
  mergeBackOpen: boolean;
  onCopyPath: (path: string) => void;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
  onOpenMergeBack?: (worktree: ManagedWorktreeInfo) => void;
}) {
  const { t } = useTranslation();
  const canReveal = worktree.health !== "missing";
  const canPrune = isWorktreePrunable(worktree);
  const canRemove = isWorktreeRemovable(worktree);
  const canMergeBack =
    Boolean(onOpenMergeBack) && isWorktreeMergeable(worktree);

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1">
      <AssociatedThreadsAction
        threads={worktree.threads}
        onOpenThread={onOpenThread}
      />

      {canMergeBack && onOpenMergeBack && (
        <Button
          type="button"
          variant={mergeBackOpen ? "secondary" : "outline"}
          size="sm"
          data-testid="managed-worktree-merge-back"
          disabled={busy}
          onClick={() => onOpenMergeBack(worktree)}
          className="rounded-lg"
        >
          <GitMerge data-icon="inline-start" />
          <span>{t("worktreeManage.mergeBack.action")}</span>
        </Button>
      )}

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
          <AppTooltipContent side="bottom">
            <span className="text-xs">
              {t("worktreeManage.newThreadInWorktreeTooltip")}
            </span>
          </AppTooltipContent>
        </Tooltip>
      )}

      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="managed-worktree-more-actions"
              aria-label={t("git.moreActionsLabel")}
              disabled={busy}
              className="rounded-lg text-muted-foreground hover:text-foreground"
            />
          }
        >
          {pruning ? (
            <AppSpinner className="size-3.5" />
          ) : (
            <MoreHorizontal className="size-4" />
          )}
        </DropdownMenuTrigger>
        <AppDropdownMenuContent align="end" className="min-w-44">
          <AppDropdownMenuItem
            data-testid="managed-worktree-copy-path"
            onClick={() => onCopyPath(displayPath)}
          >
            {copied ? (
              <Check className="size-3.5 text-success" />
            ) : (
              <Copy className="size-3.5" />
            )}
            <span>
              {copied
                ? t("worktreeManage.copiedPath")
                : t("worktreeManage.copyPath")}
            </span>
          </AppDropdownMenuItem>
          {canReveal && (
            <AppDropdownMenuItem
              data-testid="managed-worktree-reveal"
              onClick={() => onRevealPath(worktree)}
            >
              <FolderOpen className="size-3.5" />
              <span>{t("worktreeManage.revealInFileManager")}</span>
            </AppDropdownMenuItem>
          )}
          {canPrune && (
            <AppDropdownMenuItem
              data-testid="managed-worktree-prune"
              disabled={busy}
              onClick={() => onPrune(worktree)}
            >
              {pruning ? (
                <AppSpinner className="size-3.5" />
              ) : (
                <FolderOpen className="size-3.5" />
              )}
              <span>
                {pruning
                  ? t("worktreeManage.pruningAction")
                  : t("worktreeManage.pruneAction")}
              </span>
            </AppDropdownMenuItem>
          )}
          {canRemove && (
            <>
              <DropdownMenuSeparator />
              <AppDropdownMenuItem
                data-testid="managed-worktree-remove"
                disabled={busy}
                onClick={() => onRequestRemove(worktree)}
                className="text-destructive-surface-foreground focus:text-destructive-surface-foreground"
              >
                <Trash2 className="size-3.5" />
                <span>{t("worktreeManage.removeAction")}</span>
              </AppDropdownMenuItem>
            </>
          )}
        </AppDropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

// Renders one managed worktree row with metadata, status badges, actions, and optional inline merge-back panel.
export function WorktreeManageRow(props: WorktreeManageRowProps) {
  const [copied, copyPath] = useCopyFeedback();
  const displayPath = props.worktree.executionPath || props.worktree.path;
  const activeMergePanel =
    props.mergeBackPanel?.worktreePath === props.worktree.path
      ? props.mergeBackPanel
      : null;

  return (
    <li
      data-testid="managed-worktree-row"
      data-path={props.worktree.path}
      data-health={props.worktree.health}
      className="flex min-w-0 flex-col px-3.5 py-3"
    >
      <div className="flex min-w-0 flex-col gap-2.5 sm:flex-row sm:items-start sm:gap-3">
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
          mergeBackOpen={activeMergePanel !== null}
          onCopyPath={(path) => void copyPath(path)}
          onOpenThread={props.onOpenThread}
          onStartThreadInWorktree={props.onStartThreadInWorktree}
          onRevealPath={props.onRevealPath}
          onRequestRemove={props.onRequestRemove}
          onPrune={props.onPrune}
          onOpenMergeBack={props.onOpenMergeBack}
        />
      </div>
      {activeMergePanel &&
        props.onMergeBackTargetChange &&
        props.onMergeBackStrategyChange &&
        props.onMergeBackRemoveAfterChange &&
        props.onCloseMergeBack &&
        props.onSubmitMergeBack && (
          <WorktreeMergeBackPanel
            panel={activeMergePanel}
            merging={Boolean(props.merging)}
            conflictAgentDisabled={props.conflictAgentDisabled}
            conflictAgentTooltip={props.conflictAgentTooltip}
            dispatchingConflictToAgent={props.dispatchingConflictToAgent}
            onTargetBranchChange={props.onMergeBackTargetChange}
            onStrategyChange={props.onMergeBackStrategyChange}
            onRemoveAfterMergeChange={props.onMergeBackRemoveAfterChange}
            onResolveConflictsWithAgent={
              props.onResolveMergeBackConflictsWithAgent
            }
            onCancel={props.onCloseMergeBack}
            onSubmit={props.onSubmitMergeBack}
          />
        )}
    </li>
  );
}
