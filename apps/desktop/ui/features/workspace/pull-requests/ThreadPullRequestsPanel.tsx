/**
 * Thread-detail forward-linked Pull Requests panel backed by `pr_list_thread_links`.
 * Displays every pull request associated with the active thread—state, review verdict, CI checks
 * rollup, merge conflict indicator, branch range, and one-click browser or live-checks navigation.
 */
import type {
  PullRequestSnapshot,
  ThreadPullRequestLink,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  GitPullRequest,
  ListChecks,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useThreadProjection } from "@/agent/projection";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { GuardedActionButton } from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { isThreadWritable } from "@/lib/utils";
import {
  appToast,
  useLayoutStore,
  useLifecycleStore,
  useThreadActivityStore,
} from "@/state";
import {
  type AgentDispatchAvailability,
  resolveAgentDispatchAvailability,
  runLockedPullRequestAutoFixAll,
} from "./pullRequestAgentActions";
import {
  resolveChecksStateMeta,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
} from "./pullRequestModel";
import {
  getExecutionRootPullRequestSlice,
  getThreadPullRequestLinksSlice,
  pullRequestStore,
  usePullRequestStore,
} from "./pullRequestStore";

export interface ThreadPullRequestsPanelBodyProps {
  links: readonly ThreadPullRequestLink[];
  loading?: boolean;
  error?: string | null;
  activeBranchPullRequest?: PullRequestSnapshot | null;
  collapsed?: boolean;
  agentAvailability?: AgentDispatchAvailability;
  autoFixingAll?: boolean;
  onToggleCollapsed?: () => void;
  onRefresh: () => void;
  onOpenExternalUrl: (url: string) => void;
  onInspectActivePullRequest?: () => void;
  onAutoFixActivePullRequest?: () => void;
}

export interface ThreadPullRequestsPanelProps {
  threadId: string;
}

// Checks whether a persisted thread PR link refers to the active branch's live PR snapshot.
export function isMatchingActiveBranchPullRequest(
  link: Pick<ThreadPullRequestLink, "host" | "repositoryKey" | "prNumber">,
  activePr: PullRequestSnapshot | null | undefined,
): boolean {
  if (!activePr) return false;
  return (
    link.prNumber === activePr.number &&
    link.host.trim().toLowerCase() === activePr.host.trim().toLowerCase() &&
    link.repositoryKey.trim().toLowerCase() ===
      activePr.repositoryKey.trim().toLowerCase()
  );
}

// Renders the guarded Auto-fix button on a linked PR card when failing checks or changes are requested.
function ThreadPullRequestAutoFixButton({
  prNumber,
  agentAvailability,
  autoFixingAll,
  onAutoFixActivePullRequest,
}: {
  prNumber: number;
  agentAvailability: AgentDispatchAvailability;
  autoFixingAll: boolean;
  onAutoFixActivePullRequest: () => void;
}) {
  const { t } = useTranslation();
  const label = autoFixingAll
    ? t("pullRequests.autoFixAllSending")
    : t("pullRequests.autoFixAllAction");

  return (
    <GuardedActionButton
      type="button"
      variant="outline"
      size="xs"
      data-testid={`thread-linked-pr-autofix-${prNumber}`}
      disabled={agentAvailability.disabled || autoFixingAll}
      disabledReason={
        agentAvailability.disabled && agentAvailability.reasonKey
          ? t(agentAvailability.reasonKey)
          : null
      }
      onClick={onAutoFixActivePullRequest}
      className="gap-1"
    >
      <Sparkles className="size-3" />
      <span>{label}</span>
    </GuardedActionButton>
  );
}

// Renders one associated pull-request row with state, review, CI checks, conflict, and jump actions.
function ThreadPullRequestCard({
  link,
  matchesActiveBranchPr,
  hasActionableFeedback,
  agentAvailability,
  autoFixingAll,
  onOpenExternalUrl,
  onInspectActivePullRequest,
  onAutoFixActivePullRequest,
}: {
  link: ThreadPullRequestLink;
  matchesActiveBranchPr: boolean;
  hasActionableFeedback: boolean;
  agentAvailability: AgentDispatchAvailability;
  autoFixingAll: boolean;
  onOpenExternalUrl: (url: string) => void;
  onInspectActivePullRequest?: () => void;
  onAutoFixActivePullRequest?: () => void;
}) {
  const { t } = useTranslation();
  const stateMeta = resolvePullRequestStateMeta(
    link.state,
    link.state === "draft",
  );
  const reviewMeta = resolveReviewDecisionMeta(link.reviewDecision);
  const checksMeta = resolveChecksStateMeta(link.checksState);
  const isRoutineOpen = link.state === "open";
  const showReviewBadge =
    link.reviewDecision === "changes_requested" ||
    link.reviewDecision === "review_required";
  const showChecksBadge =
    link.checksState === "failing" || link.checksState === "pending";

  return (
    <div
      data-testid={`thread-linked-pr-card-${link.prNumber}`}
      className="flex flex-col gap-1.5 py-2.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="shrink-0 font-mono text-xs font-medium text-muted-foreground tabular-nums">
            #{link.prNumber}
          </span>
          {isRoutineOpen ? (
            <span className="text-xs font-medium text-success">
              {t(stateMeta.labelKey)}
            </span>
          ) : (
            <StatusBadge tone={stateMeta.tone}>
              {t(stateMeta.labelKey)}
            </StatusBadge>
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {link.title}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {matchesActiveBranchPr &&
            hasActionableFeedback &&
            onAutoFixActivePullRequest && (
              <ThreadPullRequestAutoFixButton
                prNumber={link.prNumber}
                agentAvailability={agentAvailability}
                autoFixingAll={autoFixingAll}
                onAutoFixActivePullRequest={onAutoFixActivePullRequest}
              />
            )}
          {matchesActiveBranchPr && onInspectActivePullRequest && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid={`thread-linked-pr-inspect-${link.prNumber}`}
              onClick={onInspectActivePullRequest}
              className="gap-1"
            >
              <ListChecks className="size-3" />
              <span>{t("pullRequests.viewStatusAndChecksAction")}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid={`thread-linked-pr-open-${link.prNumber}`}
            onClick={() => onOpenExternalUrl(link.url)}
            className="gap-1"
          >
            <ExternalLink className="size-3" />
            <span>{t("pullRequests.openInBrowserAction")}</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-muted-foreground">
          <span className="truncate">{link.repositoryKey}</span>
          <span className="text-subtle-foreground">·</span>
          <span className="truncate">{link.headBranch}</span>
          <ArrowRight className="size-3 shrink-0 text-subtle-foreground" />
          <span className="truncate">{link.baseBranch}</span>
        </span>

        <div className="flex flex-wrap items-center gap-2">
          {showReviewBadge ? (
            <StatusBadge tone={reviewMeta.tone}>
              {t(reviewMeta.labelKey)}
            </StatusBadge>
          ) : (
            <span
              className={cn(
                "text-xs",
                link.reviewDecision === "approved"
                  ? "font-medium text-success"
                  : "text-muted-foreground",
              )}
            >
              {t(reviewMeta.labelKey)}
            </span>
          )}
          {showChecksBadge ? (
            <StatusBadge tone={checksMeta.tone} className="gap-1">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  checksMeta.dotClassName,
                )}
              />
              <span>{t(checksMeta.labelKey)}</span>
            </StatusBadge>
          ) : (
            <span
              className={cn(
                "inline-flex items-center gap-1 text-xs",
                link.checksState === "passing"
                  ? "font-medium text-success"
                  : "text-muted-foreground",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  checksMeta.dotClassName,
                )}
              />
              <span>{t(checksMeta.labelKey)}</span>
            </span>
          )}
          {link.mergeability === "conflicting" && (
            <StatusBadge
              tone="warning"
              data-testid={`thread-linked-pr-conflict-${link.prNumber}`}
              className="gap-1"
            >
              <AlertTriangle className="size-3 shrink-0" />
              <span>{t("pullRequests.mergeConflictTitle")}</span>
            </StatusBadge>
          )}
        </div>
      </div>
    </div>
  );
}

// Presentational thread-linked PRs panel shared by `ThreadPullRequestsPanel`.
export function ThreadPullRequestsPanelBody({
  links,
  loading = false,
  error = null,
  activeBranchPullRequest = null,
  collapsed = false,
  agentAvailability = { disabled: false, reasonKey: null },
  autoFixingAll = false,
  onToggleCollapsed,
  onRefresh,
  onOpenExternalUrl,
  onInspectActivePullRequest,
  onAutoFixActivePullRequest,
}: ThreadPullRequestsPanelBodyProps) {
  const { t } = useTranslation();

  if (links.length === 0 && !error) {
    return null;
  }

  return (
    <div data-testid="thread-linked-prs-panel" className="shrink-0 px-6 pt-3">
      <div className="mx-auto w-full max-w-4xl">
        {error && links.length === 0 ? (
          <StatusAlert
            tone="destructive"
            density="compact"
            data-testid="thread-linked-prs-error"
            icon={<AlertCircle />}
            title={t("pullRequests.threadLinksErrorTitle")}
            description={error}
            action={
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onRefresh}
              >
                <RefreshCw />
                <span>{t("pullRequests.linkedThreadsRetry")}</span>
              </Button>
            }
          />
        ) : (
          <section className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
                <span>
                  {t("pullRequests.threadLinksHeading", {
                    count: links.length,
                  })}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="thread-linked-prs-refresh"
                  aria-label={t("pullRequests.threadLinksRefreshAria")}
                  disabled={loading}
                  onClick={onRefresh}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <RefreshCw
                    className={cn(
                      "size-3.5",
                      loading && "animate-spin motion-reduce:animate-none",
                    )}
                  />
                </Button>
                {onToggleCollapsed && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="thread-linked-prs-toggle"
                    aria-expanded={!collapsed}
                    aria-label={
                      collapsed
                        ? t("pullRequests.threadLinksExpandAria")
                        : t("pullRequests.threadLinksCollapseAria")
                    }
                    onClick={onToggleCollapsed}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {collapsed ? (
                      <ChevronDown className="size-3.5" />
                    ) : (
                      <ChevronUp className="size-3.5" />
                    )}
                  </Button>
                )}
              </div>
            </div>

            {error && (
              <StatusAlert
                tone="destructive"
                density="compact"
                data-testid="thread-linked-prs-error"
                icon={<AlertCircle />}
                title={t("pullRequests.threadLinksErrorTitle")}
                description={error}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={onRefresh}
                  >
                    <RefreshCw />
                    <span>{t("pullRequests.linkedThreadsRetry")}</span>
                  </Button>
                }
              />
            )}

            {!collapsed && (
              <div className="flex max-h-56 flex-col divide-y divide-border-subtle overflow-y-auto border-t border-border-subtle">
                {links.map((link) => {
                  const matchesActiveBranchPr =
                    isMatchingActiveBranchPullRequest(
                      link,
                      activeBranchPullRequest,
                    );
                  const hasActionableFeedback =
                    link.checksState === "failing" ||
                    link.reviewDecision === "changes_requested" ||
                    (matchesActiveBranchPr &&
                      (activeBranchPullRequest?.checksState === "failing" ||
                        activeBranchPullRequest?.reviewDecision ===
                          "changes_requested"));

                  return (
                    <ThreadPullRequestCard
                      key={`${link.host}|${link.repositoryKey}|${link.prNumber}`}
                      link={link}
                      matchesActiveBranchPr={matchesActiveBranchPr}
                      hasActionableFeedback={hasActionableFeedback}
                      agentAvailability={agentAvailability}
                      autoFixingAll={autoFixingAll}
                      onOpenExternalUrl={onOpenExternalUrl}
                      onInspectActivePullRequest={onInspectActivePullRequest}
                      onAutoFixActivePullRequest={onAutoFixActivePullRequest}
                    />
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

// Connected thread-detail Pull Requests panel subscribing to `pullRequestStore` for `threadId`.
export function ThreadPullRequestsPanel({
  threadId,
}: ThreadPullRequestsPanelProps) {
  const { t } = useTranslation();
  const [expandedThreadId, setExpandedThreadId] = useState<string | null>(null);
  const hasElevatedTopAlert = useLifecycleStore((state) =>
    Boolean(state.elevatedTopAlertThreadIds[threadId]),
  );
  const prevElevatedRef = useRef(hasElevatedTopAlert);
  useEffect(() => {
    const wasElevated = prevElevatedRef.current;
    prevElevatedRef.current = hasElevatedTopAlert;
    if (hasElevatedTopAlert && !wasElevated) {
      setExpandedThreadId(null);
    }
  }, [hasElevatedTopAlert]);
  const collapsed = expandedThreadId !== threadId;

  const threadLinksByThreadId = usePullRequestStore(
    (state) => state.threadLinksByThreadId,
  );
  const byRoot = usePullRequestStore((state) => state.byRoot);
  const activeRootKey = usePullRequestStore((state) => state.activeRootKey);
  const dispatchKind = usePullRequestStore(
    (state) => state.dispatchingByThreadId[threadId] ?? null,
  );
  const threadBusy = useThreadActivityStore((state) =>
    Boolean(
      state.runningThreadIds[threadId] ||
        state.pendingApprovalThreadIds[threadId],
    ),
  );

  const linksSlice = getThreadPullRequestLinksSlice(
    threadLinksByThreadId,
    threadId,
  );
  const threadProjection = useThreadProjection(threadId);
  const threadWritable = threadProjection?.snapshot?.thread
    ? isThreadWritable(threadProjection.snapshot.thread)
    : true;
  const activeBranchPr =
    getExecutionRootPullRequestSlice(byRoot, activeRootKey).status
      ?.pullRequest ?? null;
  const autoFixingAll = dispatchKind === "autofix";
  const agentAvailability = resolveAgentDispatchAvailability({
    activeThreadId: threadId,
    activeThreadBusy: threadBusy,
    threadWritable,
    dispatching: dispatchKind !== null,
  });

  const handleOpenExternalUrl = (url: string) => {
    void openExternalUrl(url).catch(() => {
      appToast.error(t("pullRequests.openExternalUrlFailed"));
    });
  };

  const handleRefresh = () => {
    const store = pullRequestStore.getState();
    void store.refreshBranchStatus({ forceRefresh: true }).finally(() => {
      void store.loadThreadPullRequests(threadId);
    });
  };

  // Opens the Changes side-pane tab and live PR status popover directly for the matching active branch PR.
  const handleInspectActivePullRequest = () => {
    useLayoutStore.getState().openSidePaneTab("changes");
    pullRequestStore.getState().openStatusPopover();
  };

  // Loads unresolved review threads and failing check logs on demand and dispatches Auto-fix all.
  const handleAutoFixActivePullRequest = () => {
    if (!activeBranchPr) return;
    const store = pullRequestStore.getState();
    void runLockedPullRequestAutoFixAll({
      pr: activeBranchPr,
      threadId,
      tryBeginDispatch: store.tryBeginAgentDispatch,
      endDispatch: store.endAgentDispatch,
      loadReviewThreads: (pr) => store.loadReviewThreads(pr),
      loadCheckLog: (pr, check) => store.loadCheckLog(pr, check),
      getCheckLogsByKey: () => pullRequestStore.getState().checkLogsByKey,
    })
      .then((dispatched) => {
        if (!dispatched) return;
        appToast.success(t("pullRequests.sendToAgentSuccess"));
      })
      .catch(() => {
        appToast.error(t("pullRequests.sendToAgentFailed"));
      });
  };

  return (
    <ThreadPullRequestsPanelBody
      links={linksSlice.items}
      loading={linksSlice.loading}
      error={linksSlice.error}
      activeBranchPullRequest={activeBranchPr}
      collapsed={collapsed}
      agentAvailability={agentAvailability}
      autoFixingAll={autoFixingAll}
      onToggleCollapsed={() =>
        setExpandedThreadId((prev) => (prev === threadId ? null : threadId))
      }
      onRefresh={handleRefresh}
      onOpenExternalUrl={handleOpenExternalUrl}
      onInspectActivePullRequest={handleInspectActivePullRequest}
      onAutoFixActivePullRequest={handleAutoFixActivePullRequest}
    />
  );
}
