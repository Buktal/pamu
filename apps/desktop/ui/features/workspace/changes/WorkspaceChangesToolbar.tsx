/**
 * Top source-switcher toolbar, compact Commit / Push / PR delivery actions,
 * and status/error banners for `WorkspaceChangesPane`.
 */

import type { GitDiffScope, PullRequestSnapshot } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CloudDownload,
  CloudUpload,
  GitCommitHorizontal,
  GitPullRequest,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  X,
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
import { SegmentedControl } from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type GitRemoteSyncOperationKind,
  hasMatchingBranchUpstream,
} from "@/features/workspace/git";
import { PullRequestStatusPopover } from "@/features/workspace/pull-requests";

export interface WorkspaceChangesToolbarProps {
  activeSource: GitDiffScope;
  unstagedCount: number;
  stagedCount: number;
  visibleCount: number;
  totalChangeCount: number;
  aheadCount: number;
  currentBranch: string | null;
  upstreamBranch: string | null;
  remotes?: readonly string[];
  hasRemotes: boolean;
  detachedHead: boolean;
  branchPullRequest: PullRequestSnapshot | null;
  mutating: boolean;
  remoteSyncing?: GitRemoteSyncOperationKind | null;
  cancellingRemoteSync?: boolean;
  canCompleteOperation?: boolean;
  refreshing: boolean;
  displayedMutationError: string | null;
  onSourceChange: (next: GitDiffScope) => void;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
  onFetchRemote?: () => void;
  onPullRemote?: () => void;
  onCancelRemoteSync?: () => void;
  onStashPush?: () => void;
  onStashPop?: () => void;
  onManualRefresh: () => void;
  onDismissMutationError: () => void;
}

// Derives disabled states and i18n tooltip keys for the Push and Create PR toolbar triggers.
function deriveDeliveryActionGuards(params: {
  aheadCount: number;
  hasMatchingUpstream: boolean;
  hasRemotes: boolean;
  detachedHead: boolean;
  mutating: boolean;
}) {
  const {
    aheadCount,
    hasMatchingUpstream,
    hasRemotes,
    detachedHead,
    mutating,
  } = params;
  return {
    pushDisabled:
      mutating ||
      detachedHead ||
      !hasRemotes ||
      (hasMatchingUpstream && aheadCount === 0),
    pushTooltipKey: detachedHead
      ? ("git.detachedHeadRemoteActionTooltip" as const)
      : !hasRemotes
        ? ("git.noRemoteConfiguredTooltip" as const)
        : hasMatchingUpstream && aheadCount === 0
          ? ("git.pushUpToDateMessage" as const)
          : ("pullRequests.pushTriggerTooltip" as const),
    createPrDisabled: mutating || detachedHead || !hasRemotes,
    createPrTooltipKey: detachedHead
      ? ("git.detachedHeadRemoteActionTooltip" as const)
      : !hasRemotes
        ? ("git.noRemoteConfiguredTooltip" as const)
        : ("git.createPullRequestAction" as const),
  };
}

interface ChangesDeliveryActionsProps {
  aheadCount: number;
  currentBranch: string | null;
  upstreamBranch: string | null;
  remotes?: readonly string[];
  hasRemotes: boolean;
  detachedHead: boolean;
  branchPullRequest: PullRequestSnapshot | null;
  mutating: boolean;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
}

// Renders conditional Push (with ahead count badge) and existing PR `#number` status popover.
function ChangesDeliveryActions(props: ChangesDeliveryActionsProps) {
  const { t } = useTranslation();
  const hasMatchingUpstream = hasMatchingBranchUpstream(
    props.currentBranch,
    props.upstreamBranch,
    props.remotes,
  );
  const guards = deriveDeliveryActionGuards({
    aheadCount: props.aheadCount,
    hasMatchingUpstream,
    hasRemotes: props.hasRemotes,
    detachedHead: props.detachedHead,
    mutating: props.mutating,
  });
  const showPush =
    props.aheadCount > 0 || (props.hasRemotes && !hasMatchingUpstream);

  return (
    <>
      {showPush && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="git-changes-push-trigger"
          disabled={guards.pushDisabled}
          title={guards.pushDisabled ? t(guards.pushTooltipKey) : undefined}
          onClick={props.onOpenPushDialog}
          className="gap-1"
        >
          <CloudUpload />
          <span className="@max-[420px]/changes-toolbar:hidden">
            {t("pullRequests.pushTriggerShort")}
          </span>
          {props.aheadCount > 0 && (
            <span
              data-testid="git-changes-push-ahead-badge"
              className="font-mono text-xs tabular-nums text-muted-foreground"
            >
              {t("git.composerPillAheadBadge", { count: props.aheadCount })}
            </span>
          )}
        </Button>
      )}

      {props.branchPullRequest && (
        <PullRequestStatusPopover pullRequest={props.branchPullRequest} />
      )}
    </>
  );
}

// Renders the unstaged/staged segmented toggle switcher with tabular file counts.
function ChangesSourceToggle({
  activeSource,
  unstagedCount,
  stagedCount,
  onSourceChange,
}: {
  activeSource: GitDiffScope;
  unstagedCount: number;
  stagedCount: number;
  onSourceChange: (next: GitDiffScope) => void;
}) {
  const { t } = useTranslation();

  return (
    <SegmentedControl
      value={activeSource}
      onValueChange={onSourceChange}
      size="xs"
      ariaLabel={t("git.sourceScopeAriaLabel")}
      options={[
        {
          value: "unstaged",
          label: t("git.sourceUnstaged"),
          testId: "git-source-unstaged",
          badge: (
            <span className="font-mono text-xs tabular-nums text-subtle-foreground">
              {unstagedCount}
            </span>
          ),
        },
        {
          value: "staged",
          label: t("git.sourceStaged"),
          testId: "git-source-staged",
          badge: (
            <span className="font-mono text-xs tabular-nums text-subtle-foreground">
              {stagedCount}
            </span>
          ),
        },
      ]}
    />
  );
}

// Renders in-progress remote sync progress and dismissible mutation-error alerts below the Changes toolbar.
function ChangesToolbarStatusBanners({
  remoteSyncing,
  cancellingRemoteSync,
  onCancelRemoteSync,
  displayedMutationError,
  onDismissMutationError,
}: {
  remoteSyncing: GitRemoteSyncOperationKind | null;
  cancellingRemoteSync: boolean;
  onCancelRemoteSync?: () => void;
  displayedMutationError: string | null;
  onDismissMutationError: () => void;
}) {
  const { t } = useTranslation();

  if (!remoteSyncing && !displayedMutationError) return null;

  return (
    <>
      {remoteSyncing && (
        <StatusAlert
          flush
          data-testid="git-remote-sync-banner"
          tone="info"
          density="compact"
          icon={<AppSpinner className="size-3.5" />}
          description={t(
            remoteSyncing === "fetch"
              ? "git.fetchingRemoteBanner"
              : "git.pullingRemoteBanner",
          )}
          className="shrink-0 border-b border-border-subtle"
          action={
            onCancelRemoteSync && (
              <Button
                type="button"
                variant="destructive-outline"
                size="xs"
                data-testid="git-remote-sync-cancel"
                disabled={cancellingRemoteSync}
                onClick={onCancelRemoteSync}
              >
                {t(
                  cancellingRemoteSync
                    ? "git.cancellingRemoteSyncAction"
                    : "git.cancelRemoteSyncAction",
                )}
              </Button>
            )
          }
        />
      )}
      {displayedMutationError && (
        <StatusAlert
          flush
          data-testid="git-mutation-error-banner"
          tone="destructive"
          density="compact"
          icon={<AlertCircle />}
          description={displayedMutationError}
          className="shrink-0 border-b border-border-subtle"
          action={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={onDismissMutationError}
              className="text-destructive-surface-foreground"
            >
              <X />
            </Button>
          }
        />
      )}
    </>
  );
}

// Renders the batch Stage/Unstage All and Commit toolbar triggers.
function ChangesStageAndCommitButtons({
  activeSource,
  visibleCount,
  totalChangeCount,
  canCompleteOperation,
  mutating,
  onBatchStageAction,
  onOpenCommitDialog,
}: {
  activeSource: GitDiffScope;
  visibleCount: number;
  totalChangeCount: number;
  canCompleteOperation: boolean;
  mutating: boolean;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
}) {
  const { t } = useTranslation();
  const isStagedSource = activeSource === "staged";
  const batchDisabled = mutating || visibleCount === 0;
  const batchLabel = isStagedSource ? t("git.unstageAll") : t("git.stageAll");
  const batchTooltip = batchLabel;
  const commitDisabled =
    mutating || (totalChangeCount === 0 && !canCompleteOperation);
  const commitTooltip =
    totalChangeCount === 0 && !canCompleteOperation
      ? t("git.composerPillCommitCleanTooltip")
      : t("git.commitChangesAction");

  return (
    <>
      {visibleCount > 0 && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="git-batch-stage-action"
                aria-label={batchLabel}
                disabled={batchDisabled}
                onClick={onBatchStageAction}
                className="text-muted-foreground"
              />
            }
          >
            {isStagedSource ? <Minus /> : <Plus />}
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">{batchTooltip}</span>
          </AppTooltipContent>
        </Tooltip>
      )}

      {commitDisabled ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="git-changes-commit-trigger"
                  disabled
                  onClick={onOpenCommitDialog}
                >
                  <GitCommitHorizontal />
                  <span className="@max-[360px]/changes-toolbar:hidden">
                    {t("git.commitActionShort")}
                  </span>
                </Button>
              </span>
            }
          />
          <AppTooltipContent side="bottom">
            <span className="text-sm">{commitTooltip}</span>
          </AppTooltipContent>
        </Tooltip>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="git-changes-commit-trigger"
          onClick={onOpenCommitDialog}
        >
          <GitCommitHorizontal />
          <span className="@max-[360px]/changes-toolbar:hidden">
            {t("git.commitActionShort")}
          </span>
        </Button>
      )}
    </>
  );
}

// Renders the unstaged/staged toggle bar, batch stage/commit/push/PR/refresh actions, and status alerts.
export function WorkspaceChangesToolbar(props: WorkspaceChangesToolbarProps) {
  const { t } = useTranslation();

  const createPrDisabled =
    props.mutating || props.detachedHead || !props.hasRemotes;

  return (
    <>
      <div className="@container/changes-toolbar flex h-10 shrink-0 flex-nowrap items-center justify-between gap-1.5 border-b border-border-subtle px-2.5">
        <ChangesSourceToggle
          activeSource={props.activeSource}
          unstagedCount={props.unstagedCount}
          stagedCount={props.stagedCount}
          onSourceChange={props.onSourceChange}
        />

        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          <ChangesStageAndCommitButtons
            activeSource={props.activeSource}
            visibleCount={props.visibleCount}
            totalChangeCount={props.totalChangeCount}
            canCompleteOperation={Boolean(props.canCompleteOperation)}
            mutating={props.mutating}
            onBatchStageAction={props.onBatchStageAction}
            onOpenCommitDialog={props.onOpenCommitDialog}
          />

          <ChangesDeliveryActions
            aheadCount={props.aheadCount}
            currentBranch={props.currentBranch}
            upstreamBranch={props.upstreamBranch}
            remotes={props.remotes}
            hasRemotes={props.hasRemotes}
            detachedHead={props.detachedHead}
            branchPullRequest={props.branchPullRequest}
            mutating={props.mutating}
            onOpenPushDialog={props.onOpenPushDialog}
            onOpenCreatePullRequest={props.onOpenCreatePullRequest}
          />

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="git-changes-refresh"
                  aria-label={t("git.refresh")}
                  disabled={props.refreshing}
                  onClick={props.onManualRefresh}
                  className="shrink-0 text-muted-foreground"
                />
              }
            >
              <RefreshCw className={cn(props.refreshing && "animate-spin")} />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("git.refresh")}</span>
            </AppTooltipContent>
          </Tooltip>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="git-changes-more-actions"
                  aria-label={t("git.moreActionsLabel")}
                  disabled={props.mutating}
                  className="shrink-0 text-muted-foreground"
                />
              }
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent align="end" className="min-w-56">
              {!props.branchPullRequest && (
                <>
                  <AppDropdownMenuItem
                    data-testid="git-changes-create-pr-trigger"
                    disabled={createPrDisabled}
                    onClick={props.onOpenCreatePullRequest}
                  >
                    <GitPullRequest className="size-3.5" />
                    <span>{t("git.createPullRequestAction")}</span>
                  </AppDropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              {props.onFetchRemote && (
                <AppDropdownMenuItem
                  disabled={!props.hasRemotes || Boolean(props.remoteSyncing)}
                  onClick={props.onFetchRemote}
                >
                  <CloudDownload className="size-3.5" />
                  <span>{t("git.fetchRemoteAction")}</span>
                </AppDropdownMenuItem>
              )}
              {props.onPullRemote && (
                <AppDropdownMenuItem
                  disabled={
                    !props.hasRemotes ||
                    props.detachedHead ||
                    Boolean(props.remoteSyncing)
                  }
                  onClick={props.onPullRemote}
                >
                  <CloudDownload className="size-3.5" />
                  <span>{t("git.pullRemoteAction")}</span>
                </AppDropdownMenuItem>
              )}
              {(props.onFetchRemote || props.onPullRemote) &&
                (props.onStashPush || props.onStashPop) && (
                  <DropdownMenuSeparator />
                )}
              {props.onStashPush && (
                <AppDropdownMenuItem
                  disabled={props.totalChangeCount === 0}
                  onClick={props.onStashPush}
                >
                  <Archive className="size-3.5" />
                  <span>{t("git.stashPushAction")}</span>
                </AppDropdownMenuItem>
              )}
              {props.onStashPop && (
                <AppDropdownMenuItem onClick={props.onStashPop}>
                  <ArchiveRestore className="size-3.5" />
                  <span>{t("git.stashPopAction")}</span>
                </AppDropdownMenuItem>
              )}
            </AppDropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <ChangesToolbarStatusBanners
        remoteSyncing={props.remoteSyncing ?? null}
        cancellingRemoteSync={Boolean(props.cancellingRemoteSync)}
        onCancelRemoteSync={props.onCancelRemoteSync}
        displayedMutationError={props.displayedMutationError}
        onDismissMutationError={props.onDismissMutationError}
      />
    </>
  );
}
