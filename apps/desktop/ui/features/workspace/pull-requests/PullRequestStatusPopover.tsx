/**
 * Compact Pull Request status pill and floating review/checks/linked-threads popover
 * mounted inside `WorkspaceChangesToolbar` whenever the active branch has a Pull Request.
 * Pairs semantic DESIGN.md tokens with manual force-refresh, validated browser opening,
 * review verdicts, grouped CI checks, and one-click linked-thread navigation.
 */
import type {
  PullRequestCheck,
  PullRequestCheckLogResult,
  PullRequestLinkedThread,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitPullRequest,
  RefreshCw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppPopoverContent,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { appToast, useNavigationStore, useThreadActivityStore } from "@/state";
import {
  getPullRequestCheckRowKey,
  PullRequestChecksList,
} from "./PullRequestChecksList";
import {
  navigateToPullRequestLinkedThread,
  PullRequestLinkedThreads,
} from "./PullRequestLinkedThreads";
import { PullRequestReviewThreads } from "./PullRequestReviewThreads";
import {
  type AgentDispatchAvailability,
  buildCheckFailurePrompt,
  buildReviewThreadPrompt,
  dispatchPullRequestPromptToActiveThread,
  resolveAgentDispatchAvailability,
  runPullRequestAutoFixAll,
} from "./pullRequestAgentActions";
import {
  groupPullRequestChecks,
  resolveChecksStateMeta,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
} from "./pullRequestModel";
import {
  getExecutionRootPullRequestSlice,
  getPullRequestCheckLogSlice,
  getPullRequestReviewThreadsSlice,
  type PullRequestCheckLogSlice,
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
  reviewThreads?: readonly PullRequestReviewThread[];
  reviewThreadsLoading?: boolean;
  reviewThreadsError?: string | null;
  reviewThreadsTruncated?: boolean;
  expandedCheckKeys?: ReadonlySet<string>;
  getCheckLogSlice?: (check: PullRequestCheck) => PullRequestCheckLogSlice;
  agentAvailability?: AgentDispatchAvailability;
  autoFixingAll?: boolean;
  onToggleCompletedChecks: () => void;
  onRefresh: () => void;
  onOpenExternalUrl: (url: string) => void;
  onRetryLinkedThreads: () => void;
  onSelectLinkedThread: (thread: PullRequestLinkedThread) => void;
  onRetryReviewThreads?: () => void;
  onToggleCheckLog?: (check: PullRequestCheck) => void;
  onRetryCheckLog?: (check: PullRequestCheck) => void;
  onSendReviewThreadToAgent?: (thread: PullRequestReviewThread) => void;
  onSendCheckToAgent?: (
    check: PullRequestCheck,
    logResult?: PullRequestCheckLogResult | null,
  ) => void;
  onAutoFixAll?: () => void;
}

export interface PullRequestStatusPopoverProps {
  pullRequest: PullRequestSnapshot;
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
          className="size-3 shrink-0 text-destructive-surface-foreground"
        />
      );
    case "review_required":
      return (
        <Clock
          aria-hidden="true"
          className="size-3 shrink-0 text-warning-surface-foreground"
        />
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
            <span className="font-mono text-xs font-medium text-muted-foreground">
              #{pullRequest.number}
            </span>
            <StatusBadge tone={stateMeta.tone}>
              {t(stateMeta.labelKey)}
            </StatusBadge>
          </div>
          <p className="m-0 line-clamp-2 text-base font-medium text-popover-foreground">
            {pullRequest.title}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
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

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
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
        <span className="text-xs font-medium text-muted-foreground">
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
                className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-sm"
              >
                <span className="min-w-0 truncate text-sm text-foreground">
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
        <p className="m-0 px-2 text-xs text-muted-foreground">
          {t("pullRequests.sectionReviewersEmpty")}
        </p>
      )}
    </section>
  );
}

// Renders the single primary Auto-fix all button with a disabled reason tooltip when unavailable.
function AutoFixAllButton({
  agentAvailability,
  autoFixingAll,
  onAutoFixAll,
}: {
  agentAvailability: AgentDispatchAvailability;
  autoFixingAll: boolean;
  onAutoFixAll: () => void;
}) {
  const { t } = useTranslation();
  const button = (
    <Button
      type="button"
      variant="default"
      size="xs"
      data-testid="pr-auto-fix-all"
      disabled={agentAvailability.disabled || autoFixingAll}
      onClick={onAutoFixAll}
      className="w-full justify-center gap-1.5"
    >
      <Sparkles className="size-3.5 shrink-0" />
      <span>
        {autoFixingAll
          ? t("pullRequests.autoFixAllSending")
          : t("pullRequests.autoFixAllAction")}
      </span>
    </Button>
  );

  if (!agentAvailability.disabled || !agentAvailability.reasonKey) {
    return button;
  }

  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex w-full" />}>
        {button}
      </TooltipTrigger>
      <AppTooltipContent side="top">
        <span className="text-sm">{t(agentAvailability.reasonKey)}</span>
      </AppTooltipContent>
    </Tooltip>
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
  reviewThreads = [],
  reviewThreadsLoading = false,
  reviewThreadsError = null,
  reviewThreadsTruncated = false,
  expandedCheckKeys,
  getCheckLogSlice,
  agentAvailability = { disabled: false, reasonKey: null },
  autoFixingAll = false,
  onToggleCompletedChecks,
  onRefresh,
  onOpenExternalUrl,
  onRetryLinkedThreads,
  onSelectLinkedThread,
  onRetryReviewThreads,
  onToggleCheckLog,
  onRetryCheckLog,
  onSendReviewThreadToAgent,
  onSendCheckToAgent,
  onAutoFixAll,
}: PullRequestStatusPopoverBodyProps) {
  const { t } = useTranslation();
  const checksMeta = resolveChecksStateMeta(pullRequest.checksState);
  const attentionChecksCount = groupPullRequestChecks(pullRequest.checks)
    .attention.length;
  const hasActionableFeedback =
    reviewThreads.length > 0 ||
    attentionChecksCount > 0 ||
    pullRequest.checksState === "failing" ||
    pullRequest.reviewDecision === "changes_requested";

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

      {hasActionableFeedback && onAutoFixAll && (
        <AutoFixAllButton
          agentAvailability={agentAvailability}
          autoFixingAll={autoFixingAll}
          onAutoFixAll={onAutoFixAll}
        />
      )}

      {pullRequest.mergeability === "conflicting" && (
        <StatusAlert
          tone="warning"
          density="compact"
          data-testid="pr-merge-conflict-alert"
          icon={<AlertTriangle />}
          title={t("pullRequests.mergeConflictTitle")}
          description={t("pullRequests.mergeConflictDescription")}
          className="py-2"
        />
      )}

      <Separator className="bg-border-subtle" />

      <PullRequestReviewSection pullRequest={pullRequest} />

      <Separator className="bg-border-subtle" />

      <section
        data-testid="pr-review-threads-section"
        className="flex flex-col gap-1.5"
      >
        <span className="text-xs font-medium text-muted-foreground">
          {t("pullRequests.sectionReviewThreadsTitle", {
            count: reviewThreads.length,
          })}
        </span>
        <PullRequestReviewThreads
          threads={reviewThreads}
          loading={reviewThreadsLoading}
          error={reviewThreadsError}
          truncated={reviewThreadsTruncated}
          agentAvailability={agentAvailability}
          onRetry={onRetryReviewThreads ?? onRefresh}
          onSendThreadToAgent={onSendReviewThreadToAgent}
        />
      </section>

      <Separator className="bg-border-subtle" />

      <section className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {t("pullRequests.sectionChecksTitle")}
          </span>
          <StatusBadge tone={checksMeta.tone}>
            {t(checksMeta.labelKey)}
          </StatusBadge>
        </div>
        <PullRequestChecksList
          checks={pullRequest.checks}
          showCompleted={showCompletedChecks}
          expandedCheckKeys={expandedCheckKeys}
          getCheckLogSlice={getCheckLogSlice}
          agentAvailability={agentAvailability}
          onToggleCompleted={onToggleCompletedChecks}
          onOpenExternalUrl={onOpenExternalUrl}
          onToggleCheckLog={onToggleCheckLog}
          onRetryCheckLog={onRetryCheckLog}
          onSendCheckToAgent={onSendCheckToAgent}
        />
      </section>

      <Separator className="bg-border-subtle" />

      <section className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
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
}: PullRequestStatusPopoverProps) {
  const { t } = useTranslation();
  const [showCompletedChecks, setShowCompletedChecks] = useState(false);
  const [expandedCheckKeys, setExpandedCheckKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [dispatching, setDispatching] = useState(false);

  const open = usePullRequestStore((state) => state.statusPopoverOpen);
  const activeRootKey = usePullRequestStore((state) => state.activeRootKey);
  const byRoot = usePullRequestStore((state) => state.byRoot);
  const reviewThreadsByPr = usePullRequestStore(
    (state) => state.reviewThreadsByPr,
  );
  const checkLogsByKey = usePullRequestStore((state) => state.checkLogsByKey);
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const activeThreadBusy = useThreadActivityStore((state) =>
    activeThreadId
      ? Boolean(
          state.runningThreadIds[activeThreadId] ||
            state.pendingApprovalThreadIds[activeThreadId],
        )
      : false,
  );

  const slice = getExecutionRootPullRequestSlice(byRoot, activeRootKey);
  const reviewThreadsSlice = getPullRequestReviewThreadsSlice(
    reviewThreadsByPr,
    pullRequest,
  );
  const agentAvailability = resolveAgentDispatchAvailability({
    activeThreadId,
    activeThreadBusy,
    dispatching,
  });

  // Resets disclosure states whenever the popover closes.
  useEffect(() => {
    if (!open) {
      setShowCompletedChecks(false);
      setExpandedCheckKeys(new Set());
    }
  }, [open]);

  // Opens an external PR or check-details URL through the validated desktop host opener.
  const handleOpenExternalUrl = (url: string) => {
    void openExternalUrl(url).catch(() => {
      appToast.error(t("pullRequests.openExternalUrlFailed"));
    });
  };

  // Navigates directly to the clicked linked thread and closes the popover cleanly.
  const handleSelectLinkedThread = (thread: PullRequestLinkedThread) => {
    navigateToPullRequestLinkedThread(thread, {
      onBeforeNavigate: () =>
        pullRequestStore.getState().setStatusPopoverOpen(false),
    });
  };

  // Toggles inline failure log expansion and fetches the check log strictly on demand.
  const handleToggleCheckLog = (check: PullRequestCheck) => {
    const key = getPullRequestCheckRowKey(check);
    const willExpand = !expandedCheckKeys.has(key);
    setExpandedCheckKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (willExpand) {
      void pullRequestStore.getState().loadCheckLog(pullRequest, check);
    }
  };

  // Dispatches a bounded prompt to the active thread with toast feedback.
  const dispatchPrompt = async (prompt: string) => {
    if (!activeThreadId) return;
    setDispatching(true);
    try {
      await dispatchPullRequestPromptToActiveThread({ activeThreadId, prompt });
      appToast.success(t("pullRequests.sendToAgentSuccess"));
      pullRequestStore.getState().setStatusPopoverOpen(false);
    } catch {
      appToast.error(t("pullRequests.sendToAgentFailed"));
    } finally {
      setDispatching(false);
    }
  };

  // Fetches cached/on-demand check log if needed and sends the check failure to the active agent.
  const handleSendCheckToAgent = (
    check: PullRequestCheck,
    cachedLogResult?: PullRequestCheckLogResult | null,
  ) => {
    if (!activeThreadId) return;
    setDispatching(true);
    void (async () => {
      try {
        const logResult =
          cachedLogResult ??
          (await pullRequestStore.getState().loadCheckLog(pullRequest, check));
        await dispatchPullRequestPromptToActiveThread({
          activeThreadId,
          prompt: buildCheckFailurePrompt(pullRequest, check, logResult),
        });
        appToast.success(t("pullRequests.sendToAgentSuccess"));
        pullRequestStore.getState().setStatusPopoverOpen(false);
      } catch {
        appToast.error(t("pullRequests.sendToAgentFailed"));
      } finally {
        setDispatching(false);
      }
    })();
  };

  // Bundles all unresolved review threads and failing CI check logs into one Auto-fix all turn.
  const handleAutoFixAll = () => {
    if (!activeThreadId) return;
    setDispatching(true);
    const store = pullRequestStore.getState();
    void runPullRequestAutoFixAll({
      pr: pullRequest,
      activeThreadId,
      loadReviewThreads: (pr) => store.loadReviewThreads(pr),
      loadCheckLog: (pr, check) => store.loadCheckLog(pr, check),
      getCheckLogsByKey: () => pullRequestStore.getState().checkLogsByKey,
    })
      .then(() => {
        appToast.success(t("pullRequests.sendToAgentSuccess"));
        pullRequestStore.getState().setStatusPopoverOpen(false);
      })
      .catch(() => {
        appToast.error(t("pullRequests.sendToAgentFailed"));
      })
      .finally(() => {
        setDispatching(false);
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
        className="max-h-[min(70dvh,32rem)] w-96 max-w-[calc(100vw-2rem)] gap-0 overflow-y-auto p-0 shadow-md"
      >
        <PullRequestStatusPopoverBody
          pullRequest={pullRequest}
          refreshing={slice.refreshing || slice.loading}
          showCompletedChecks={showCompletedChecks}
          linkedThreads={slice.linkedThreads}
          linkedThreadsLoading={slice.linkedThreadsLoading}
          linkedThreadsError={slice.linkedThreadsError}
          activeThreadId={activeThreadId}
          reviewThreads={reviewThreadsSlice.result?.threads ?? []}
          reviewThreadsLoading={reviewThreadsSlice.loading}
          reviewThreadsError={reviewThreadsSlice.error}
          reviewThreadsTruncated={reviewThreadsSlice.result?.truncated ?? false}
          expandedCheckKeys={expandedCheckKeys}
          getCheckLogSlice={(check) =>
            getPullRequestCheckLogSlice(checkLogsByKey, pullRequest, check)
          }
          agentAvailability={agentAvailability}
          autoFixingAll={dispatching}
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
          onRetryReviewThreads={() =>
            void pullRequestStore
              .getState()
              .loadReviewThreads(pullRequest, { forceRefresh: true })
          }
          onToggleCheckLog={handleToggleCheckLog}
          onRetryCheckLog={(check) =>
            void pullRequestStore
              .getState()
              .loadCheckLog(pullRequest, check, { forceRefresh: true })
          }
          onSendReviewThreadToAgent={(thread) =>
            void dispatchPrompt(buildReviewThreadPrompt(pullRequest, thread))
          }
          onSendCheckToAgent={handleSendCheckToAgent}
          onAutoFixAll={handleAutoFixAll}
        />
      </AppPopoverContent>
    </Popover>
  );
}
