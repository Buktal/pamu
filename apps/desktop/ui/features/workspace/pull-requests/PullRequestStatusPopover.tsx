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
  PullRequestReviewThread,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, GitPullRequest } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useThreadProjection } from "@/agent/projection";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { isThreadWritable } from "@/lib/utils";
import { appToast, useNavigationStore, useThreadActivityStore } from "@/state";
import {
  getPullRequestCheckRowKey,
  PullRequestChecksList,
} from "./PullRequestChecksList";
import {
  navigateToPullRequestLinkedThread,
  PullRequestLinkedThreads,
} from "./PullRequestLinkedThreads";
import {
  AutoFixAllButton,
  PullRequestPopoverHeader,
  PullRequestReviewSection,
  ReviewDecisionIcon,
} from "./PullRequestPopoverSections";
import { PullRequestReviewThreads } from "./PullRequestReviewThreads";
import {
  type AgentDispatchAvailability,
  buildReviewThreadPrompt,
  dispatchLockedPullRequestCheckPrompt,
  dispatchLockedSinglePullRequestPrompt,
  refreshPullRequestPopoverChecks,
  resolveAgentDispatchAvailability,
  runLockedPullRequestAutoFixAll,
} from "./pullRequestAgentActions";
import {
  formatPullRequestRef,
  groupPullRequestChecks,
  resolveChecksStateMeta,
  resolvePullRequestForgeKind,
} from "./pullRequestModel";
import {
  getExecutionRootPullRequestSlice,
  getPullRequestCheckLogSlice,
  getPullRequestReviewThreadsSlice,
  type PullRequestCheckLogSlice,
  pullRequestStore,
  usePullRequestStore,
} from "./pullRequestStore";
import {
  buildLinkedThreadsKey,
  selectLinkedThreadsForPullRequest,
} from "./pullRequestStoreState";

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
          {pullRequest.checksState === "failing" ||
          pullRequest.checksState === "pending" ? (
            <StatusBadge tone={checksMeta.tone}>
              {t(checksMeta.labelKey)}
            </StatusBadge>
          ) : (
            <span
              className={cn(
                "text-xs",
                pullRequest.checksState === "passing"
                  ? "font-medium text-success"
                  : "text-muted-foreground",
              )}
            >
              {t(checksMeta.labelKey)}
            </span>
          )}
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

// Renders the compact toolbar PR/MR status pill trigger showing `#number`/`!number`, review icon, and CI rollup dot.
function PullRequestStatusTrigger({
  pullRequest,
}: {
  pullRequest: PullRequestSnapshot;
}) {
  const { t } = useTranslation();
  const checksMeta = resolveChecksStateMeta(pullRequest.checksState);
  const forgeKind = resolvePullRequestForgeKind(pullRequest);
  const prRef = formatPullRequestRef(pullRequest.number, forgeKind);

  return (
    <PopoverTrigger
      render={
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="git-changes-pr-status-trigger"
          aria-label={t(
            forgeKind === "gitlab"
              ? "pullRequests.statusTriggerMrAria"
              : "pullRequests.statusTriggerAria",
            { number: pullRequest.number },
          )}
          className="gap-1.5 font-mono"
        />
      }
    >
      <GitPullRequest className="size-3 shrink-0 text-muted-foreground" />
      <span className="tabular-nums">{prRef}</span>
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
  const mountedRef = useRef(true);
  const popoverSessionRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const open = usePullRequestStore((state) => state.statusPopoverOpen);
  const activeRootKey = usePullRequestStore((state) => state.activeRootKey);
  const byRoot = usePullRequestStore((state) => state.byRoot);
  const reviewThreadsByPr = usePullRequestStore(
    (state) => state.reviewThreadsByPr,
  );
  const checkLogsByKey = usePullRequestStore((state) => state.checkLogsByKey);
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const dispatchKind = usePullRequestStore((state) =>
    activeThreadId
      ? (state.dispatchingByThreadId[activeThreadId] ?? null)
      : null,
  );
  const activeThreadBusy = useThreadActivityStore((state) =>
    activeThreadId
      ? Boolean(
          state.runningThreadIds[activeThreadId] ||
            state.pendingApprovalThreadIds[activeThreadId],
        )
      : false,
  );

  const activeThreadProjection = useThreadProjection(activeThreadId);
  const threadWritable = activeThreadProjection?.snapshot?.thread
    ? isThreadWritable(activeThreadProjection.snapshot.thread)
    : true;
  const slice = getExecutionRootPullRequestSlice(byRoot, activeRootKey);
  const linkedThreads = selectLinkedThreadsForPullRequest(slice, pullRequest);
  const reviewThreadsSlice = getPullRequestReviewThreadsSlice(
    reviewThreadsByPr,
    pullRequest,
  );
  const isDispatchingForThread = dispatchKind !== null;
  const agentAvailability = resolveAgentDispatchAvailability({
    activeThreadId,
    activeThreadBusy,
    threadWritable,
    dispatching: isDispatchingForThread,
  });

  // Resets disclosure states and invalidates in-flight popover refreshes on close, root, or PR change.
  const prKey = buildLinkedThreadsKey(pullRequest);
  const sessionKey = `${open}\0${activeRootKey ?? ""}\0${prKey}`;
  const prevSessionKeyRef = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      popoverSessionRef.current += 1;
      setExpandedCheckKeys(new Set());
    }
    if (!open) {
      setShowCompletedChecks(false);
    }
  }, [open, sessionKey]);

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

  const dispatchPrompt = async (prompt: string) => {
    const store = pullRequestStore.getState();
    try {
      const outcome = await dispatchLockedSinglePullRequestPrompt({
        activeThreadId,
        prompt,
        tryBeginDispatch: store.tryBeginAgentDispatch,
        endDispatch: store.endAgentDispatch,
      });
      if (outcome !== "dispatched") return;
      appToast.success(t("pullRequests.sendToAgentSuccess"));
      pullRequestStore.getState().setStatusPopoverOpen(false);
    } catch {
      appToast.error(t("pullRequests.sendToAgentFailed"));
    }
  };

  const handleSendCheckToAgent = (
    check: PullRequestCheck,
    cachedLogResult?: PullRequestCheckLogResult | null,
  ) => {
    const store = pullRequestStore.getState();
    void dispatchLockedPullRequestCheckPrompt({
      activeThreadId,
      pr: pullRequest,
      check,
      cachedLogResult,
      tryBeginDispatch: store.tryBeginAgentDispatch,
      endDispatch: store.endAgentDispatch,
      loadCheckLog: (pr, item) =>
        pullRequestStore.getState().loadCheckLog(pr, item),
    })
      .then((outcome) => {
        if (outcome !== "dispatched") return;
        appToast.success(t("pullRequests.sendToAgentSuccess"));
        pullRequestStore.getState().setStatusPopoverOpen(false);
      })
      .catch(() => appToast.error(t("pullRequests.sendToAgentFailed")));
  };

  const handleAutoFixAll = () => {
    if (!activeThreadId) return;
    const store = pullRequestStore.getState();
    void runLockedPullRequestAutoFixAll({
      pr: pullRequest,
      threadId: activeThreadId,
      tryBeginDispatch: store.tryBeginAgentDispatch,
      endDispatch: store.endAgentDispatch,
      loadReviewThreads: (pr) => store.loadReviewThreads(pr),
      loadCheckLog: (pr, check) => store.loadCheckLog(pr, check),
      getCheckLogsByKey: () => pullRequestStore.getState().checkLogsByKey,
    })
      .then((dispatched) => {
        if (!dispatched) return;
        appToast.success(t("pullRequests.sendToAgentSuccess"));
        pullRequestStore.getState().setStatusPopoverOpen(false);
      })
      .catch(() => appToast.error(t("pullRequests.sendToAgentFailed")));
  };

  const handleRefreshPopover = () => {
    const store = pullRequestStore.getState();
    const capturedSession = popoverSessionRef.current;
    const capturedRootKey = store.activeRootKey;
    const capturedBranch = store.activeBranch;
    void refreshPullRequestPopoverChecks({
      expandedSnapshot: new Set(expandedCheckKeys),
      getCheckRowKey: getPullRequestCheckRowKey,
      isStillValid: (nextPr) => {
        const latest = pullRequestStore.getState();
        return (
          mountedRef.current &&
          popoverSessionRef.current === capturedSession &&
          latest.statusPopoverOpen &&
          latest.activeRootKey === capturedRootKey &&
          latest.activeBranch === capturedBranch &&
          (!nextPr || buildLinkedThreadsKey(nextPr) === prKey)
        );
      },
      refreshBranchStatus: () =>
        store.refreshBranchStatus({ forceRefresh: true }),
      loadCheckLog: (pr, check, opts) =>
        pullRequestStore.getState().loadCheckLog(pr, check, opts),
      onExpandedKeysChange: setExpandedCheckKeys,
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
          linkedThreads={linkedThreads}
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
          autoFixingAll={dispatchKind === "autofix"}
          onToggleCompletedChecks={() =>
            setShowCompletedChecks((prev) => !prev)
          }
          onRefresh={handleRefreshPopover}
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
