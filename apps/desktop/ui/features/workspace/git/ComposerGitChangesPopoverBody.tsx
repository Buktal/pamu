/**
 * Popover body and PR status indicators for `ComposerGitChangesPill`.
 * Renders changed files, clean-ahead commit summary, or linked open PR summary
 * alongside context-aware Commit, Push/Publish (honoring `hasMatchingBranchUpstream`),
 * and Create/View PR action rows with review-decision icons and CI status dots.
 */
import type {
  GitStatusSnapshot,
  PullRequestChecksState,
  PullRequestReviewDecision,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  CheckCircle2,
  ChevronRight,
  Clock,
  CloudUpload,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  XCircle,
} from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Separator } from "@/components/ui/separator";
import {
  hasMatchingBranchUpstream,
  isOpenPullRequest,
} from "@/features/workspace/git-workflow/gitPushModel";
import {
  buildCombinedChangedFiles,
  type CombinedGitChangeEntry,
  resolveGitBranchLabel,
} from "@/features/workspace/git-workflow/gitWorkflowModel";
import { splitChangePath } from "./gitModel";

export interface ComposerGitChangesPopoverBodyProps {
  status: GitStatusSnapshot;
  activeBranchPullRequest: PullRequestSnapshot | null;
  writeLeaseBusy: boolean;
  onOpenFileDiff: (path: string, preferredScope: "unstaged" | "staged") => void;
  onViewAllChanges: () => void;
  onOpenBranchView: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenPullRequest: () => void;
}

// Maps rolled-up PR CI check state onto a DESIGN.md semantic status dot token matching PullRequestStatusPopover.
function resolvePrChecksDotClass(checksState: PullRequestChecksState): string {
  switch (checksState) {
    case "passing":
      return "bg-success";
    case "failing":
      return "bg-destructive";
    case "pending":
      return "bg-warning";
    default:
      return "bg-subtle-foreground";
  }
}

// Renders a compact semantic review-decision icon matching `PullRequestStatusPopover`.
function ComposerPrReviewIcon({
  decision,
}: {
  decision: PullRequestReviewDecision;
}) {
  switch (decision) {
    case "approved":
      return (
        <CheckCircle2
          aria-hidden="true"
          data-testid="composer-git-pr-review-icon"
          data-review-decision="approved"
          className="size-3 shrink-0 text-success"
        />
      );
    case "changes_requested":
      return (
        <XCircle
          aria-hidden="true"
          data-testid="composer-git-pr-review-icon"
          data-review-decision="changes_requested"
          className="size-3 shrink-0 text-destructive-surface-foreground"
        />
      );
    case "review_required":
      return (
        <Clock
          aria-hidden="true"
          data-testid="composer-git-pr-review-icon"
          data-review-decision="review_required"
          className="size-3 shrink-0 text-warning-surface-foreground"
        />
      );
    default:
      return null;
  }
}

// Renders compact PR review-decision icon and CI checks status dot alongside `#N` in trigger and popover rows.
export function ComposerPrStatusIndicators({
  pullRequest,
}: {
  pullRequest: PullRequestSnapshot;
}) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <ComposerPrReviewIcon decision={pullRequest.reviewDecision} />
      <span
        data-testid="composer-git-pr-checks-dot"
        data-checks-state={pullRequest.checksState}
        aria-hidden="true"
        className={cn(
          "size-2 shrink-0 rounded-full",
          resolvePrChecksDotClass(pullRequest.checksState),
        )}
      />
    </span>
  );
}

// Renders one popover action row, wrapping disabled actions with a descriptive tooltip when provided.
function ComposerGitActionRow({
  testId,
  icon,
  label,
  trailing,
  disabled = false,
  disabledTooltip,
  onClick,
}: {
  testId: string;
  icon: ReactNode;
  label: string;
  trailing?: ReactNode;
  disabled?: boolean;
  disabledTooltip?: string | null;
  onClick: () => void;
}) {
  if (disabled) {
    const disabledButton = (
      <Pressable
        type="button"
        disabled
        data-testid={testId}
        className="flex h-8 w-full cursor-not-allowed items-center justify-between gap-2 rounded-md px-2 text-left text-base text-subtle-foreground"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 [&_svg]:size-4">{icon}</span>
          <span className="truncate">{label}</span>
        </span>
        {trailing}
      </Pressable>
    );
    if (!disabledTooltip) return disabledButton;
    return (
      <Tooltip>
        <TooltipTrigger
          render={<span className="block w-full">{disabledButton}</span>}
        />
        <AppTooltipContent side="right">
          <span className="text-sm">{disabledTooltip}</span>
        </AppTooltipContent>
      </Tooltip>
    );
  }

  return (
    <Pressable
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-left text-base text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-muted-foreground [&_svg]:size-4">
          {icon}
        </span>
        <span className="truncate">{label}</span>
      </span>
      {trailing}
    </Pressable>
  );
}

// Renders one clickable changed file entry row inside the composer Git changes popover.
function ComposerGitFileRow({
  entry,
  onOpenFileDiff,
}: {
  entry: CombinedGitChangeEntry;
  onOpenFileDiff: (path: string, preferredScope: "unstaged" | "staged") => void;
}) {
  const { t } = useTranslation();
  const displayPath = entry.workspaceRelativePath ?? entry.path;
  const { fileName, parentDir } = splitChangePath(displayPath);

  return (
    <Pressable
      type="button"
      data-testid={`composer-git-file-${entry.path}`}
      onClick={() => onOpenFileDiff(entry.path, entry.preferredScope)}
      className="flex h-8 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <WorkspaceFileIcon
          name={fileName}
          kind="file"
          className="size-4 shrink-0"
        />
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="truncate text-base font-normal text-foreground">
            {fileName}
          </span>
          {parentDir && (
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              {parentDir}
            </span>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 text-sm tabular-nums">
        {entry.isBinary ? (
          <span className="text-subtle-foreground">{t("git.binaryShort")}</span>
        ) : (
          <>
            <span className="text-git-added">+{entry.additions}</span>
            <span className="text-git-deleted">-{entry.deletions}</span>
          </>
        )}
      </div>
    </Pressable>
  );
}

// Renders the top popover summary: changed files when dirty, outgoing commits when clean-ahead, or open PR info.
function ComposerGitFilesSummary({
  combinedFiles,
  aheadCount,
  openPr,
  onOpenFileDiff,
}: {
  combinedFiles: readonly CombinedGitChangeEntry[];
  aheadCount: number;
  openPr: PullRequestSnapshot | null;
  onOpenFileDiff: (path: string, preferredScope: "unstaged" | "staged") => void;
}) {
  const { t } = useTranslation();

  if (combinedFiles.length > 0) {
    return (
      <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto [scrollbar-gutter:stable]">
        {combinedFiles.map((entry) => (
          <ComposerGitFileRow
            key={entry.path}
            entry={entry}
            onOpenFileDiff={onOpenFileDiff}
          />
        ))}
      </div>
    );
  }

  if (aheadCount > 0) {
    return (
      <div
        data-testid="composer-git-ahead-summary"
        className="flex items-center gap-2 px-2.5 py-2 text-sm text-muted-foreground"
      >
        <CloudUpload className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">
          {t("git.composerPillAheadSummary", { count: aheadCount })}
        </span>
      </div>
    );
  }

  if (openPr) {
    return (
      <div
        data-testid="composer-git-pr-summary"
        className="flex items-center justify-between gap-2 px-2.5 py-2 text-sm text-muted-foreground"
      >
        <span className="flex min-w-0 items-center gap-2">
          <GitPullRequest className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">
            {t("git.composerPillPrBadge", { number: openPr.number })} ·{" "}
            {openPr.title}
          </span>
        </span>
        <ComposerPrStatusIndicators pullRequest={openPr} />
      </div>
    );
  }

  return (
    <div className="px-2.5 py-2 text-sm text-muted-foreground">
      {t("git.cleanTreeTitle")}
    </div>
  );
}

// Derives disabled states and localized tooltip keys for Commit, Push, and PR popover actions.
function derivePopoverActionGuards(params: {
  isDirty: boolean;
  aheadCount: number;
  hasMatchingUpstream: boolean;
  hasRemotes: boolean;
  isDetached: boolean;
  hasOpenPr: boolean;
  writeLeaseBusy: boolean;
}) {
  const {
    isDirty,
    aheadCount,
    hasMatchingUpstream,
    hasRemotes,
    isDetached,
    hasOpenPr,
    writeLeaseBusy,
  } = params;
  return {
    commitDisabled: !isDirty || writeLeaseBusy,
    commitTooltipKey: writeLeaseBusy
      ? ("git.writeLeaseBlockedTooltip" as const)
      : ("git.composerPillCommitCleanTooltip" as const),
    pushDisabled:
      writeLeaseBusy ||
      isDetached ||
      !hasRemotes ||
      (hasMatchingUpstream && aheadCount === 0),
    pushTooltipKey: writeLeaseBusy
      ? ("git.writeLeaseBlockedTooltip" as const)
      : isDetached
        ? ("git.detachedHeadRemoteActionTooltip" as const)
        : !hasRemotes
          ? ("git.noRemoteConfiguredTooltip" as const)
          : hasMatchingUpstream && aheadCount === 0
            ? ("git.pushUpToDateMessage" as const)
            : null,
    prDisabled: isDetached || !hasRemotes || (writeLeaseBusy && !hasOpenPr),
    prTooltipKey: isDetached
      ? ("git.detachedHeadRemoteActionTooltip" as const)
      : !hasRemotes
        ? ("git.noRemoteConfiguredTooltip" as const)
        : writeLeaseBusy && !hasOpenPr
          ? ("git.writeLeaseBlockedTooltip" as const)
          : null,
  };
}

interface ComposerGitPopoverActionRowsProps {
  fileCount: number;
  isDirty: boolean;
  aheadCount: number;
  hasMatchingUpstream: boolean;
  branchDisplay: string;
  openPr: PullRequestSnapshot | null;
  guards: ReturnType<typeof derivePopoverActionGuards>;
  onViewAllChanges: () => void;
  onOpenBranchView: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenPullRequest: () => void;
}

// Renders the popover's delivery action rows (View all changes, Branch, Commit, Push/Publish, PR).
function ComposerGitPopoverActionRows(
  props: ComposerGitPopoverActionRowsProps,
) {
  const { t } = useTranslation();
  const { guards, openPr } = props;

  return (
    <>
      <ComposerGitActionRow
        testId="composer-git-view-all-changes"
        icon={<FileDiff />}
        label={t("git.viewAllChanges")}
        trailing={
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {props.fileCount}
          </span>
        }
        onClick={props.onViewAllChanges}
      />
      <ComposerGitActionRow
        testId="composer-git-open-branches"
        icon={<GitBranch />}
        label={props.branchDisplay}
        trailing={
          <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
        }
        onClick={props.onOpenBranchView}
      />
      {props.isDirty && (
        <ComposerGitActionRow
          testId="composer-git-commit-action"
          icon={<GitCommitHorizontal />}
          label={t("git.commitChangesAction")}
          disabled={guards.commitDisabled}
          disabledTooltip={t(guards.commitTooltipKey)}
          onClick={props.onOpenCommitDialog}
        />
      )}
      <ComposerGitActionRow
        testId="composer-git-push-action"
        icon={<CloudUpload />}
        label={
          props.hasMatchingUpstream
            ? t("git.pushBranchAction")
            : t("git.publishBranchAction")
        }
        trailing={
          props.aheadCount > 0 ? (
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              {t("git.composerPillAheadBadge", { count: props.aheadCount })}
            </span>
          ) : null
        }
        disabled={guards.pushDisabled}
        disabledTooltip={
          guards.pushTooltipKey ? t(guards.pushTooltipKey) : null
        }
        onClick={props.onOpenPushDialog}
      />
      <ComposerGitActionRow
        testId="composer-git-pr-action"
        icon={<GitPullRequest />}
        label={
          openPr
            ? t("git.viewPullRequestAction", { number: openPr.number })
            : t("git.createPullRequestAction")
        }
        trailing={
          openPr ? <ComposerPrStatusIndicators pullRequest={openPr} /> : null
        }
        disabled={guards.prDisabled}
        disabledTooltip={guards.prTooltipKey ? t(guards.prTooltipKey) : null}
        onClick={props.onOpenPullRequest}
      />
    </>
  );
}

// Pure popover body shared between `ComposerGitChangesPill` and static-markup tests.
export function ComposerGitChangesPopoverBody(
  props: ComposerGitChangesPopoverBodyProps,
) {
  const { t } = useTranslation();
  const { status, activeBranchPullRequest, writeLeaseBusy } = props;
  const combinedFiles = useMemo(
    () => buildCombinedChangedFiles(status),
    [status],
  );
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status.summary),
    [status.summary],
  );

  const fileCount = combinedFiles.length;
  const isDirty = fileCount > 0;
  const aheadCount = status.summary.aheadCount;
  const hasMatchingUpstream = hasMatchingBranchUpstream(
    status.summary.currentBranch,
    status.summary.upstreamBranch,
    status.summary.remotes,
  );
  const openPr = isOpenPullRequest(activeBranchPullRequest)
    ? activeBranchPullRequest
    : null;
  const branchDisplay = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");

  const guards = derivePopoverActionGuards({
    isDirty,
    aheadCount,
    hasMatchingUpstream,
    hasRemotes: status.summary.remotes.length > 0,
    isDetached: headInfo.isDetached,
    hasOpenPr: openPr !== null,
    writeLeaseBusy,
  });

  return (
    <div className="flex flex-col">
      <ComposerGitFilesSummary
        combinedFiles={combinedFiles}
        aheadCount={aheadCount}
        openPr={openPr}
        onOpenFileDiff={props.onOpenFileDiff}
      />
      <Separator className="my-1 bg-border-subtle" />
      <ComposerGitPopoverActionRows
        fileCount={fileCount}
        isDirty={isDirty}
        aheadCount={aheadCount}
        hasMatchingUpstream={hasMatchingUpstream}
        branchDisplay={branchDisplay}
        openPr={openPr}
        guards={guards}
        onViewAllChanges={props.onViewAllChanges}
        onOpenBranchView={props.onOpenBranchView}
        onOpenCommitDialog={props.onOpenCommitDialog}
        onOpenPushDialog={props.onOpenPushDialog}
        onOpenPullRequest={props.onOpenPullRequest}
      />
    </div>
  );
}
