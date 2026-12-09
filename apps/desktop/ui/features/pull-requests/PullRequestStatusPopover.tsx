/**
 * Compact Pull Request status pill and floating review/checks/linked-threads popover
 * mounted inside `WorkspaceChangesToolbar` whenever the active branch has a Pull Request.
 * Pairs semantic DESIGN.md tokens with manual force-refresh, validated browser opening,
 * review verdicts, grouped CI checks, and one-click linked-thread navigation.
 */
import type {
  PullRequestLinkedThread,
  PullRequestReviewDecision,
  PullRequestSnapshot,
} from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitPullRequest,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { useNavigationStore, useNoticeStore } from "@/state";
import { PullRequestChecksList } from "./PullRequestChecksList";
import {
  type NavigateToLinkedThreadOptions,
  navigateToPullRequestLinkedThread,
  PullRequestLinkedThreads,
} from "./PullRequestLinkedThreads";
import {
  resolveChecksStateMeta,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
} from "./pullRequestModel";
import {
  getExecutionRootPullRequestSlice,
  pullRequestStore,
  usePullRequestStore,
} from "./pullRequestStore";

export interface PullRequestStatusPopoverBodyProps {
  pullRequest: PullRequestSnapshot;
  refreshing: boolean;
  showCompletedChecks: boolean;
  linkedThreads: readonly PullRequestLinkedThread[];
  linkedThreadsLoading: boolean;
  linkedThreadsError: string | null;
  activeThreadId: string | null;
  onToggleCompletedChecks: () => void;
  onRefresh: () => void;
  onOpenExternalUrl: (url: string) => void;
  onRetryLinkedThreads: () => void;
  onSelectLinkedThread: (thread: PullRequestLinkedThread) => void;
}

export interface PullRequestStatusPopoverProps {
  pullRequest: PullRequestSnapshot;
  requestWorkspaceSwitch?: NavigateToLinkedThreadOptions["requestWorkspaceSwitch"];
}

// Renders a compact semantic review-decision icon for toolbar trigger pills.
function ReviewDecisionIcon({
  decision,
}: {
  decision: PullRequestReviewDecision;
}) {
  switch (decision) {
    case "approved":
      return (
        <CheckCircle2
          aria-hidden="true"
          className="size-3 shrink-0 text-success"
        />
      );
    case "changes_requested":
      return (
        <XCircle
          aria-hidden="true"
          className="size-3 shrink-0 text-destructive"
        />
      );
    case "review_required":
      return (
        <Clock aria-hidden="true" className="size-3 shrink-0 text-warning" />
      );
    default:
      return null;
  }
}

// Renders the PR header block with `#number`, state/draft badge, branch range, diff stats, and refresh/browser actions.
function PullRequestPopoverHeader({
  pullRequest,
  refreshing,
  onRefresh,
  onOpenExternalUrl,
}: {
  pullRequest: PullRequestSnapshot;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();
  const stateMeta = resolvePullRequestStateMeta(
    pullRequest.state,
    pullRequest.isDraft,
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-ui-xs font-medium text-muted-foreground">
              #{pullRequest.number}
            </span>
            <StatusBadge tone={stateMeta.tone} shape="pill">
              {t(stateMeta.labelKey)}
            </StatusBadge>
          </div>
          <p className="m-0 line-clamp-2 text-ui-base font-medium text-popover-foreground">
            {pullRequest.title}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="pr-status-refresh"
            aria-label={t("pullRequests.refreshStatusAria")}
            disabled={refreshing}
            onClick={onRefresh}
            className="text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn(refreshing && "animate-spin")} />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="pr-status-open-browser"
            onClick={() => onOpenExternalUrl(pullRequest.url)}
          >
            <ExternalLink />
            <span>{t("pullRequests.openInBrowserAction")}</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono">
          <span className="truncate">{pullRequest.headBranch}</span>
          <ArrowRight className="size-3 shrink-0 text-subtle-foreground" />
          <span className="truncate">{pullRequest.baseBranch}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
          <span className="text-git-added">+{pullRequest.additions}</span>
          <span className="text-git-deleted">-{pullRequest.deletions}</span>
        </span>
      </div>
    </div>
  );
}

// Renders the aggregate review decision badge and per-reviewer latest verdicts list.
function PullRequestReviewSection({
  pullRequest,
}: {
  pullRequest: PullRequestSnapshot;
}) {
  const { t } = useTranslation();
  const reviewMeta = resolveReviewDecisionMeta(pullRequest.reviewDecision);

  return (
    <section data-testid="pr-review-section" className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("pullRequests.sectionReviewTitle")}
        </span>
        <StatusBadge tone={reviewMeta.tone}>
          {t(reviewMeta.labelKey)}
        </StatusBadge>
      </div>

      {pullRequest.reviewers.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {pullRequest.reviewers.map((reviewer) => {
            const verdictMeta = resolveReviewerStateMeta(reviewer.state);
            return (
              <li
                key={reviewer.login}
                className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-ui-sm"
              >
                <span className="min-w-0 truncate text-ui-control text-foreground">
                  {reviewer.name?.trim() || `@${reviewer.login}`}
                </span>
                <StatusBadge tone={verdictMeta.tone} className="shrink-0">
                  {t(verdictMeta.labelKey)}
                </StatusBadge>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="m-0 px-2 text-ui-xs text-muted-foreground">
          {t("pullRequests.sectionReviewersEmpty")}
        </p>
      )}
    </section>
  );
}

// Pure popover body shared between `PullRequestStatusPopover` and static-markup tests.
export function PullRequestStatusPopoverBody({
  pullRequest,
  refreshing,
  showCompletedChecks,
  linkedThreads,
  linkedThreadsLoading,
  linkedThreadsError,
  activeThreadId,
  onToggleCompletedChecks,
  onRefresh,
  onOpenExternalUrl,
  onRetryLinkedThreads,
  onSelectLinkedThread,
}: PullRequestStatusPopoverBodyProps) {
  const { t } = useTranslation();
  const checksMeta = resolveChecksStateMeta(pullRequest.checksState);

  return (
    <div
      data-testid="pr-status-popover-body"
      className="flex flex-col gap-3 p-3.5"
    >
      <PullRequestPopoverHeader
        pullRequest={pullRequest}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onOpenExternalUrl={onOpenExternalUrl}
      />

      {pullRequest.mergeability === "conflicting" && (
        <div
          role="alert"
          data-testid="pr-merge-conflict-alert"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-surface px-2.5 py-2 text-warning-surface-foreground"
        >
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-warning"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-ui-xs font-medium text-current">
              {t("pullRequests.mergeConflictTitle")}
            </span>
            <span className="text-ui-xs text-current">
              {t("pullRequests.mergeConflictDescription")}
            </span>
          </div>
        </div>
      )}

      <Separator className="bg-border-subtle" />

      <PullRequestReviewSection pullRequest={pullRequest} />

      <Separator className="bg-border-subtle" />

      <section className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("pullRequests.sectionChecksTitle")}
          </span>
          <StatusBadge tone={checksMeta.tone}>
            {t(checksMeta.labelKey)}
          </StatusBadge>
        </div>
        <PullRequestChecksList
          checks={pullRequest.checks}
          showCompleted={showCompletedChecks}
          onToggleCompleted={onToggleCompletedChecks}
          onOpenExternalUrl={onOpenExternalUrl}
        />
      </section>

      <Separator className="bg-border-subtle" />

      <section className="flex flex-col gap-1.5">
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("pullRequests.sectionLinkedThreadsTitle")}
        </span>
        <PullRequestLinkedThreads
          threads={linkedThreads}
          loading={linkedThreadsLoading}
          error={linkedThreadsError}
          activeThreadId={activeThreadId}
          onRetry={onRetryLinkedThreads}
          onSelectThread={onSelectLinkedThread}
        />
      </section>
    </div>
  );
}

// Renders the compact toolbar PR status pill trigger showing `#number`, review icon, and CI rollup dot.
function PullRequestStatusTrigger({
  pullRequest,
}: {
  pullRequest: PullRequestSnapshot;
}) {
  const { t } = useTranslation();
  const checksMeta = resolveChecksStateMeta(pullRequest.checksState);

  return (
    <PopoverTrigger
      render={
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="git-changes-pr-status-trigger"
          aria-label={t("pullRequests.statusTriggerAria", {
            number: pullRequest.number,
          })}
          className="gap-1.5 font-mono"
        />
      }
    >
      <GitPullRequest className="size-3 shrink-0 text-muted-foreground" />
      <span className="tabular-nums">#{pullRequest.number}</span>
      <ReviewDecisionIcon decision={pullRequest.reviewDecision} />
      <span
        data-testid="git-changes-pr-checks-dot"
        aria-hidden="true"
        className={cn("size-2 shrink-0 rounded-full", checksMeta.dotClassName)}
      />
    </PopoverTrigger>
  );
}

// Controlled toolbar PR status pill + floating popover showing reviews, grouped CI checks, and linked threads.
export function PullRequestStatusPopover({
  pullRequest,
  requestWorkspaceSwitch,
}: PullRequestStatusPopoverProps) {
  const { t } = useTranslation();
  const [showCompletedChecks, setShowCompletedChecks] = useState(false);

  const open = usePullRequestStore((state) => state.statusPopoverOpen);
  const activeRootKey = usePullRequestStore((state) => state.activeRootKey);
  const byRoot = usePullRequestStore((state) => state.byRoot);
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);

  const slice = getExecutionRootPullRequestSlice(byRoot, activeRootKey);

  // Resets the completed-checks disclosure whenever the popover closes.
  useEffect(() => {
    if (!open) {
      setShowCompletedChecks(false);
    }
  }, [open]);

  // Opens an external PR or check-details URL through the validated desktop host opener.
  const handleOpenExternalUrl = (url: string) => {
    void openExternalUrl(url).catch(() => {
      useNoticeStore
        .getState()
        .setErrorMessage(t("pullRequests.openExternalUrlFailed"));
    });
  };

  // Navigates directly to the clicked linked thread and closes the popover cleanly.
  const handleSelectLinkedThread = (thread: PullRequestLinkedThread) => {
    navigateToPullRequestLinkedThread(thread, {
      onBeforeNavigate: () =>
        pullRequestStore.getState().setStatusPopoverOpen(false),
      requestWorkspaceSwitch,
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) =>
        pullRequestStore.getState().setStatusPopoverOpen(nextOpen)
      }
    >
      <PullRequestStatusTrigger pullRequest={pullRequest} />

      <AppPopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        data-testid="pr-status-popover"
        className="w-96 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-composer-soft"
      >
        <PullRequestStatusPopoverBody
          pullRequest={pullRequest}
          refreshing={slice.refreshing || slice.loading}
          showCompletedChecks={showCompletedChecks}
          linkedThreads={slice.linkedThreads}
          linkedThreadsLoading={slice.linkedThreadsLoading}
          linkedThreadsError={slice.linkedThreadsError}
          activeThreadId={activeThreadId}
          onToggleCompletedChecks={() =>
            setShowCompletedChecks((prev) => !prev)
          }
          onRefresh={() =>
            void pullRequestStore
              .getState()
              .refreshBranchStatus({ forceRefresh: true })
          }
          onOpenExternalUrl={handleOpenExternalUrl}
          onRetryLinkedThreads={() =>
            void pullRequestStore.getState().loadLinkedThreads(pullRequest)
          }
          onSelectLinkedThread={handleSelectLinkedThread}
        />
      </AppPopoverContent>
    </Popover>
  );
}
