/**
 * Top source-switcher toolbar, compact Commit / Push / PR delivery actions,
 * and status/error banners for `WorkspaceChangesPane`.
 */

import type {
  GitDiffScope,
  GitPullStrategy,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CloudDownload,
  CloudUpload,
  FlaskConicalOff,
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
import { AppSelect, type AppSelectOption } from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  GuardedActionButton,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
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

export type ChangesPaneSource = GitDiffScope | "history";

export interface WorkspaceChangesToolbarProps {
  activeSource: ChangesPaneSource;
  unstagedCount: number;
  stagedCount: number;
  branchDiffCount?: number | null;
  visibleCount: number;
  totalChangeCount: number;
  hideTestFiles?: boolean;
  hasHeadCommit?: boolean;
  aheadCount: number;
  currentBranch: string | null;
  upstreamBranch: string | null;
  defaultBranch?: string | null;
  remotes?: readonly string[];
  hasRemotes: boolean;
  detachedHead: boolean;
  branchPullRequest: PullRequestSnapshot | null;
  mutating: boolean;
  remoteSyncing?: GitRemoteSyncOperationKind | null;
  cancellingRemoteSync?: boolean;
  remoteSyncDiverged?: boolean;
  backgroundPushing?: boolean;
  cancellingPush?: boolean;
  canCompleteOperation?: boolean;
  refreshing: boolean;
  displayedMutationError: string | null;
  onSourceChange: (next: ChangesPaneSource) => void;
  onToggleHideTestFiles?: () => void;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
  onFetchRemote?: () => void;
  onPullRemote?: (strategy?: GitPullStrategy) => void;
  onDismissRemoteSyncDiverged?: () => void;
  onCancelRemoteSync?: () => void;
  onCancelActivePush?: () => void;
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
  defaultBranch?: string | null;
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
    props.defaultBranch,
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
        <GuardedActionButton
          type="button"
          variant="outline"
          size="sm"
          data-testid="git-changes-push-trigger"
          disabled={guards.pushDisabled}
          disabledReason={guards.pushDisabled ? t(guards.pushTooltipKey) : null}
          tooltipSide="bottom"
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
        </GuardedActionButton>
      )}

      {props.branchPullRequest && (
        <PullRequestStatusPopover pullRequest={props.branchPullRequest} />
      )}
    </>
  );
}

// Renders the compact scope selector (`AppSelect`) covering unstaged, staged, branch-vs-base, and history.
function ChangesSourceSelect({
  activeSource,
  unstagedCount,
  stagedCount,
  branchDiffCount,
  onSourceChange,
}: {
  activeSource: ChangesPaneSource;
  unstagedCount: number;
  stagedCount: number;
  branchDiffCount?: number | null;
  onSourceChange: (next: ChangesPaneSource) => void;
}) {
  const { t } = useTranslation();
  const options: AppSelectOption<ChangesPaneSource>[] = [
    {
      value: "unstaged",
      label: t("git.sourceUnstaged"),
      testId: "git-source-unstaged",
      trailing: (
        <span className="ml-auto font-mono text-xs tabular-nums text-subtle-foreground">
          {unstagedCount}
        </span>
      ),
    },
    {
      value: "staged",
      label: t("git.sourceStaged"),
      testId: "git-source-staged",
      trailing: (
        <span className="ml-auto font-mono text-xs tabular-nums text-subtle-foreground">
          {stagedCount}
        </span>
      ),
    },
    {
      value: "branch_vs_base",
      label: t("git.sourceBranchVsBase"),
      testId: "git-source-branch-vs-base",
      trailing:
        branchDiffCount !== null && branchDiffCount !== undefined ? (
          <span className="ml-auto font-mono text-xs tabular-nums text-subtle-foreground">
            {branchDiffCount}
          </span>
        ) : undefined,
    },
    {
      value: "history",
      label: t("git.sourceHistory"),
      testId: "git-source-history",
    },
  ];

  return (
    <AppSelect
      value={activeSource}
      onValueChange={onSourceChange}
      options={options}
      ariaLabel={t("git.sourceScopeAriaLabel")}
      align="start"
      testId="git-source-select"
      triggerClassName="h-7 w-auto max-w-full min-w-0 gap-1.5 rounded-md px-2 text-xs font-medium"
      popupClassName="w-max min-w-48"
    />
  );
}

// Renders in-progress remote sync / background push, diverged pull strategy selector, and error alerts.
function ChangesToolbarStatusBanners({
  remoteSyncing,
  cancellingRemoteSync,
  remoteSyncDiverged,
  backgroundPushing,
  cancellingPush,
  onPullRemote,
  onDismissRemoteSyncDiverged,
  onCancelRemoteSync,
  onOpenPushDialog,
  onCancelActivePush,
  displayedMutationError,
  onDismissMutationError,
}: {
  remoteSyncing: GitRemoteSyncOperationKind | null;
  cancellingRemoteSync: boolean;
  remoteSyncDiverged: boolean;
  backgroundPushing: boolean;
  cancellingPush: boolean;
  onPullRemote?: (strategy?: GitPullStrategy) => void;
  onDismissRemoteSyncDiverged?: () => void;
  onCancelRemoteSync?: () => void;
  onOpenPushDialog: () => void;
  onCancelActivePush?: () => void;
  displayedMutationError: string | null;
  onDismissMutationError: () => void;
}) {
  const { t } = useTranslation();
  const showPlainError = Boolean(displayedMutationError) && !remoteSyncDiverged;

  if (
    !remoteSyncing &&
    !backgroundPushing &&
    !remoteSyncDiverged &&
    !showPlainError
  ) {
    return null;
  }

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
      {backgroundPushing && (
        <StatusAlert
          flush
          data-testid="git-push-background-banner"
          tone="info"
          density="compact"
          icon={<AppSpinner className="size-3.5" />}
          description={t("git.pushBackgroundBanner")}
          className="shrink-0 border-b border-border-subtle"
          action={
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="git-push-background-view"
                onClick={onOpenPushDialog}
              >
                {t("git.pushBackgroundViewAction")}
              </Button>
              {onCancelActivePush && (
                <Button
                  type="button"
                  variant="destructive-outline"
                  size="xs"
                  data-testid="git-push-background-cancel"
                  disabled={cancellingPush}
                  onClick={onCancelActivePush}
                >
                  {t(
                    cancellingPush
                      ? "git.pushCancellingAction"
                      : "git.cancelRemoteSyncAction",
                  )}
                </Button>
              )}
            </div>
          }
        />
      )}
      {remoteSyncDiverged && (
        <StatusAlert
          flush
          data-testid="git-remote-sync-diverged-banner"
          tone="warning"
          density="compact"
          icon={<AlertTriangle />}
          description={t("git.remoteSyncDivergedError")}
          className="shrink-0 items-center border-b border-border-subtle"
          action={
            <div className="flex shrink-0 items-center gap-1">
              {onPullRemote && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="git-pull-strategy-merge"
                    disabled={Boolean(remoteSyncing)}
                    onClick={() => onPullRemote("merge")}
                  >
                    {t("git.pullStrategyMergeAction")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="git-pull-strategy-rebase"
                    disabled={Boolean(remoteSyncing)}
                    onClick={() => onPullRemote("rebase")}
                  >
                    {t("git.pullStrategyRebaseAction")}
                  </Button>
                </>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("errors.dismiss")}
                onClick={onDismissRemoteSyncDiverged ?? onDismissMutationError}
                className="text-warning-surface-foreground"
              >
                <X />
              </Button>
            </div>
          }
        />
      )}
      {showPlainError && displayedMutationError && (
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
  hasHeadCommit,
  canCompleteOperation,
  mutating,
  onBatchStageAction,
  onOpenCommitDialog,
}: {
  activeSource: ChangesPaneSource;
  visibleCount: number;
  totalChangeCount: number;
  hasHeadCommit: boolean;
  canCompleteOperation: boolean;
  mutating: boolean;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
}) {
  const { t } = useTranslation();
  const isWorkingTreeSource =
    activeSource === "unstaged" || activeSource === "staged";
  const isStagedSource = activeSource === "staged";
  const batchDisabled = mutating || visibleCount === 0;
  const batchLabel = isStagedSource ? t("git.unstageAll") : t("git.stageAll");
  const batchTooltip = batchLabel;
  const commitDisabled =
    mutating ||
    (totalChangeCount === 0 && !canCompleteOperation && !hasHeadCommit);
  const commitTooltip =
    totalChangeCount === 0 && !canCompleteOperation && !hasHeadCommit
      ? t("git.composerPillCommitCleanTooltip")
      : t("git.commitChangesAction");

  return (
    <>
      {isWorkingTreeSource && visibleCount > 0 && (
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

      <GuardedActionButton
        type="button"
        variant="outline"
        size="sm"
        data-testid="git-changes-commit-trigger"
        disabled={commitDisabled}
        disabledReason={commitDisabled ? commitTooltip : null}
        tooltipSide="bottom"
        onClick={onOpenCommitDialog}
      >
        <GitCommitHorizontal />
        <span className="@max-[360px]/changes-toolbar:hidden">
          {t("git.commitActionShort")}
        </span>
      </GuardedActionButton>
    </>
  );
}

// Renders the compact scope selector, test-file filter, batch stage/commit/push/PR/refresh actions, and status alerts.
export function WorkspaceChangesToolbar(props: WorkspaceChangesToolbarProps) {
  const { t } = useTranslation();

  const createPrDisabled =
    props.mutating || props.detachedHead || !props.hasRemotes;
  const showTestFilterToggle =
    props.activeSource !== "history" &&
    props.onToggleHideTestFiles !== undefined;
  const hideTestsLabel = t(
    props.hideTestFiles
      ? "git.showTestFilesTooltip"
      : "git.hideTestFilesTooltip",
  );

  return (
    <>
      <div
        data-testid="workspace-changes-toolbar"
        className="@container/changes-toolbar flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-1 border-b border-border-subtle px-2.5 py-1.5"
      >
        <div className="flex min-w-0 max-w-48 flex-1 basis-24 items-center">
          <ChangesSourceSelect
            activeSource={props.activeSource}
            unstagedCount={props.unstagedCount}
            stagedCount={props.stagedCount}
            branchDiffCount={props.branchDiffCount}
            onSourceChange={props.onSourceChange}
          />
        </div>

        <div
          data-testid="workspace-changes-toolbar-actions"
          className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1"
        >
          {showTestFilterToggle && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant={props.hideTestFiles ? "secondary" : "ghost"}
                    size="icon-sm"
                    data-testid="git-changes-hide-tests-toggle"
                    aria-label={hideTestsLabel}
                    aria-pressed={Boolean(props.hideTestFiles)}
                    onClick={props.onToggleHideTestFiles}
                    className={cn(
                      "shrink-0",
                      props.hideTestFiles
                        ? "text-foreground"
                        : "text-muted-foreground",
                    )}
                  />
                }
              >
                <FlaskConicalOff />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">{hideTestsLabel}</span>
              </AppTooltipContent>
            </Tooltip>
          )}

          <ChangesStageAndCommitButtons
            activeSource={props.activeSource}
            visibleCount={props.visibleCount}
            totalChangeCount={props.totalChangeCount}
            hasHeadCommit={Boolean(props.hasHeadCommit)}
            canCompleteOperation={Boolean(props.canCompleteOperation)}
            mutating={props.mutating}
            onBatchStageAction={props.onBatchStageAction}
            onOpenCommitDialog={props.onOpenCommitDialog}
          />

          <ChangesDeliveryActions
            aheadCount={props.aheadCount}
            currentBranch={props.currentBranch}
            upstreamBranch={props.upstreamBranch}
            defaultBranch={props.defaultBranch}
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
                  onClick={() => props.onPullRemote?.()}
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
        remoteSyncDiverged={Boolean(props.remoteSyncDiverged)}
        backgroundPushing={Boolean(props.backgroundPushing)}
        cancellingPush={Boolean(props.cancellingPush)}
        onPullRemote={props.onPullRemote}
        onDismissRemoteSyncDiverged={props.onDismissRemoteSyncDiverged}
        onCancelRemoteSync={props.onCancelRemoteSync}
        onOpenPushDialog={props.onOpenPushDialog}
        onCancelActivePush={props.onCancelActivePush}
        displayedMutationError={props.displayedMutationError}
        onDismissMutationError={props.onDismissMutationError}
      />
    </>
  );
}
