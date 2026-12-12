/**
 * Top source-switcher toolbar, compact Commit / Push / PR delivery actions,
 * and status/error banners for `WorkspaceChangesPane`.
 */

import type { GitDiffScope, PullRequestSnapshot } from "@pamu/contracts";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CloudDownload,
  CloudUpload,
  GitCommitHorizontal,
  GitPullRequest,
  Lock,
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
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { hasMatchingBranchUpstream } from "@/features/workspace/git";
import { PullRequestStatusPopover } from "@/features/workspace/pull-requests";
import { cn } from "@/lib/utils";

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
  writeLeaseBusy: boolean;
  mutating: boolean;
  refreshing: boolean;
  displayedMutationError: string | null;
  onSourceChange: (nextValues: string[]) => void;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
  onFetchRemote?: () => void;
  onPullRemote?: () => void;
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
  writeLeaseBusy: boolean;
  mutating: boolean;
}) {
  const {
    aheadCount,
    hasMatchingUpstream,
    hasRemotes,
    detachedHead,
    writeLeaseBusy,
    mutating,
  } = params;
  return {
    pushDisabled:
      writeLeaseBusy ||
      mutating ||
      detachedHead ||
      !hasRemotes ||
      (hasMatchingUpstream && aheadCount === 0),
    pushTooltipKey: writeLeaseBusy
      ? ("git.writeLeaseBlockedTooltip" as const)
      : detachedHead
        ? ("git.detachedHeadRemoteActionTooltip" as const)
        : !hasRemotes
          ? ("git.noRemoteConfiguredTooltip" as const)
          : hasMatchingUpstream && aheadCount === 0
            ? ("git.pushUpToDateMessage" as const)
            : ("pullRequests.pushTriggerTooltip" as const),
    createPrDisabled: writeLeaseBusy || mutating || detachedHead || !hasRemotes,
    createPrTooltipKey: writeLeaseBusy
      ? ("git.writeLeaseBlockedTooltip" as const)
      : detachedHead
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
  writeLeaseBusy: boolean;
  mutating: boolean;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
}

// Renders compact Push (with ahead count badge) and PR (Create PR or `#number` status popover) toolbar controls.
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
    writeLeaseBusy: props.writeLeaseBusy,
    mutating: props.mutating,
  });

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="git-changes-push-trigger"
              disabled={guards.pushDisabled}
              onClick={props.onOpenPushDialog}
              className="gap-1"
            />
          }
        >
          <CloudUpload />
          <span>{t("pullRequests.pushTriggerShort")}</span>
          {props.aheadCount > 0 && (
            <span
              data-testid="git-changes-push-ahead-badge"
              className="font-mono text-ui-xs tabular-nums text-muted-foreground"
            >
              {t("git.composerPillAheadBadge", { count: props.aheadCount })}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{t(guards.pushTooltipKey)}</span>
        </TooltipContent>
      </Tooltip>

      {props.branchPullRequest ? (
        <PullRequestStatusPopover pullRequest={props.branchPullRequest} />
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="git-changes-create-pr-trigger"
                disabled={guards.createPrDisabled}
                onClick={props.onOpenCreatePullRequest}
              />
            }
          >
            <GitPullRequest />
            <span>{t("pullRequests.createTriggerShort")}</span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t(guards.createPrTooltipKey)}</span>
          </TooltipContent>
        </Tooltip>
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
  onSourceChange: (nextValues: string[]) => void;
}) {
  const { t } = useTranslation();

  return (
    <ToggleGroup
      value={[activeSource]}
      onValueChange={onSourceChange}
      spacing={0}
      className="rounded-lg border border-border-subtle bg-surface p-0.5"
    >
      <ToggleGroupItem
        value="unstaged"
        data-testid="git-source-unstaged"
        className={cn(
          "h-6 gap-1.5 rounded-md px-2 text-ui-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
          activeSource === "unstaged" && "bg-selected text-foreground",
        )}
      >
        <span>{t("git.sourceUnstaged")}</span>
        <span className="font-mono text-ui-xs tabular-nums text-subtle-foreground">
          {unstagedCount}
        </span>
      </ToggleGroupItem>
      <ToggleGroupItem
        value="staged"
        data-testid="git-source-staged"
        className={cn(
          "h-6 gap-1.5 rounded-md px-2 text-ui-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
          activeSource === "staged" && "bg-selected text-foreground",
        )}
      >
        <span>{t("git.sourceStaged")}</span>
        <span className="font-mono text-ui-xs tabular-nums text-subtle-foreground">
          {stagedCount}
        </span>
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

// Renders write-lease busy and dismissible mutation-error status alerts below the Changes toolbar.
function ChangesToolbarStatusBanners({
  writeLeaseBusy,
  displayedMutationError,
  onDismissMutationError,
}: {
  writeLeaseBusy: boolean;
  displayedMutationError: string | null;
  onDismissMutationError: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {writeLeaseBusy && (
        <div
          data-testid="git-write-lease-banner"
          className="shrink-0 border-b border-border-subtle px-2.5 py-2"
        >
          <StatusAlert
            tone="warning"
            icon={<Lock />}
            title={t("git.writeLeaseBusyTitle")}
            description={t("git.writeLeaseBlockedDescription")}
          />
        </div>
      )}

      {displayedMutationError && !writeLeaseBusy && (
        <div
          data-testid="git-mutation-error-banner"
          className="shrink-0 border-b border-border-subtle px-2.5 py-2"
        >
          <StatusAlert
            tone="destructive"
            density="compact"
            icon={<AlertCircle />}
            description={displayedMutationError}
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
        </div>
      )}
    </>
  );
}

// Renders the batch Stage/Unstage All and Commit toolbar triggers with write-lease tooltips.
function ChangesStageAndCommitButtons({
  activeSource,
  visibleCount,
  totalChangeCount,
  writeLeaseBusy,
  mutating,
  onBatchStageAction,
  onOpenCommitDialog,
}: {
  activeSource: GitDiffScope;
  visibleCount: number;
  totalChangeCount: number;
  writeLeaseBusy: boolean;
  mutating: boolean;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
}) {
  const { t } = useTranslation();
  const isStagedSource = activeSource === "staged";
  const batchDisabled = writeLeaseBusy || mutating || visibleCount === 0;
  const batchLabel = isStagedSource ? t("git.unstageAll") : t("git.stageAll");
  const batchTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : batchLabel;
  const commitDisabled = writeLeaseBusy || mutating || totalChangeCount === 0;
  const commitTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : totalChangeCount === 0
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
                variant="outline"
                size="xs"
                data-testid="git-batch-stage-action"
                disabled={batchDisabled}
                onClick={onBatchStageAction}
              />
            }
          >
            {isStagedSource ? <Minus /> : <Plus />}
            <span>{batchLabel}</span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{batchTooltip}</span>
          </TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="git-changes-commit-trigger"
              disabled={commitDisabled}
              onClick={onOpenCommitDialog}
            />
          }
        >
          <GitCommitHorizontal />
          <span>{t("git.commitActionShort")}</span>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{commitTooltip}</span>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

// Renders the unstaged/staged toggle bar, batch stage/commit/push/PR/refresh actions, and status alerts.
export function WorkspaceChangesToolbar(props: WorkspaceChangesToolbarProps) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border-subtle px-2.5 py-2">
        <ChangesSourceToggle
          activeSource={props.activeSource}
          unstagedCount={props.unstagedCount}
          stagedCount={props.stagedCount}
          onSourceChange={props.onSourceChange}
        />

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <ChangesStageAndCommitButtons
            activeSource={props.activeSource}
            visibleCount={props.visibleCount}
            totalChangeCount={props.totalChangeCount}
            writeLeaseBusy={props.writeLeaseBusy}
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
            writeLeaseBusy={props.writeLeaseBusy}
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
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{t("git.refresh")}</span>
            </TooltipContent>
          </Tooltip>

          {(props.onFetchRemote ||
            props.onPullRemote ||
            props.onStashPush ||
            props.onStashPop) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="git-changes-more-actions"
                    aria-label={t("git.moreActionsLabel")}
                    disabled={props.writeLeaseBusy || props.mutating}
                    className="shrink-0 text-muted-foreground"
                  />
                }
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <AppDropdownMenuContent align="end" className="w-56">
                {props.onFetchRemote && (
                  <AppDropdownMenuItem
                    disabled={!props.hasRemotes}
                    onClick={props.onFetchRemote}
                  >
                    <CloudDownload className="size-3.5" />
                    <span>{t("git.fetchRemoteAction")}</span>
                  </AppDropdownMenuItem>
                )}
                {props.onPullRemote && (
                  <AppDropdownMenuItem
                    disabled={!props.hasRemotes || props.detachedHead}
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
          )}
        </div>
      </div>

      <ChangesToolbarStatusBanners
        writeLeaseBusy={props.writeLeaseBusy}
        displayedMutationError={props.displayedMutationError}
        onDismissMutationError={props.onDismissMutationError}
      />
    </>
  );
}
