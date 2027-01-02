/**
 * Header, review summary, and Auto-fix all section components for `PullRequestStatusPopover`.
 * Kept separate from the stateful popover container to match `GitPullRequestDialogSections.tsx`.
 */
import type {
  PullRequestReviewDecision,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  RefreshCw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { GuardedActionButton } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import type { AgentDispatchAvailability } from "./pullRequestAgentActions";
import {
  formatPullRequestRef,
  resolvePullRequestForgeKind,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
} from "./pullRequestModel";

// Renders a compact semantic review-decision icon for toolbar trigger pills.
export function ReviewDecisionIcon({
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
export function PullRequestPopoverHeader({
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
  const isRoutineOpen = pullRequest.state === "open" && !pullRequest.isDraft;
  const prRef = formatPullRequestRef(
    pullRequest.number,
    resolvePullRequestForgeKind(pullRequest),
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-xs font-medium text-muted-foreground">
              {prRef}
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
            <RefreshCw
              className={cn(
                refreshing && "animate-spin motion-reduce:animate-none",
              )}
            />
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
export function PullRequestReviewSection({
  pullRequest,
}: {
  pullRequest: PullRequestSnapshot;
}) {
  const { t } = useTranslation();
  const reviewMeta = resolveReviewDecisionMeta(pullRequest.reviewDecision);
  const showDecisionBadge =
    pullRequest.reviewDecision === "changes_requested" ||
    pullRequest.reviewDecision === "review_required";

  return (
    <section data-testid="pr-review-section" className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {t("pullRequests.sectionReviewTitle")}
        </span>
        {showDecisionBadge ? (
          <StatusBadge tone={reviewMeta.tone}>
            {t(reviewMeta.labelKey)}
          </StatusBadge>
        ) : (
          <span
            className={cn(
              "text-xs",
              pullRequest.reviewDecision === "approved"
                ? "font-medium text-success"
                : "text-muted-foreground",
            )}
          >
            {t(reviewMeta.labelKey)}
          </span>
        )}
      </div>

      {pullRequest.reviewers.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {pullRequest.reviewers.map((reviewer) => {
            const verdictMeta = resolveReviewerStateMeta(reviewer.state);
            const showVerdictBadge =
              reviewer.state === "changes_requested" ||
              reviewer.state === "pending";
            return (
              <li
                key={reviewer.login}
                className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-sm"
              >
                <span className="min-w-0 truncate text-sm text-foreground">
                  {reviewer.name?.trim() || `@${reviewer.login}`}
                </span>
                {showVerdictBadge ? (
                  <StatusBadge tone={verdictMeta.tone} className="shrink-0">
                    {t(verdictMeta.labelKey)}
                  </StatusBadge>
                ) : (
                  <span
                    className={cn(
                      "shrink-0 text-xs",
                      reviewer.state === "approved"
                        ? "font-medium text-success"
                        : "text-muted-foreground",
                    )}
                  >
                    {t(verdictMeta.labelKey)}
                  </span>
                )}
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
export function AutoFixAllButton({
  agentAvailability,
  autoFixingAll,
  onAutoFixAll,
}: {
  agentAvailability: AgentDispatchAvailability;
  autoFixingAll: boolean;
  onAutoFixAll: () => void;
}) {
  const { t } = useTranslation();
  const label = autoFixingAll
    ? t("pullRequests.autoFixAllSending")
    : t("pullRequests.autoFixAllAction");

  return (
    <GuardedActionButton
      type="button"
      variant="outline"
      size="sm"
      data-testid="pr-auto-fix-all"
      disabled={agentAvailability.disabled || autoFixingAll}
      disabledReason={
        agentAvailability.disabled && agentAvailability.reasonKey
          ? t(agentAvailability.reasonKey)
          : null
      }
      onClick={onAutoFixAll}
      className="w-full justify-center gap-1.5"
    >
      <Sparkles className="size-3.5 shrink-0" />
      <span>{label}</span>
    </GuardedActionButton>
  );
}
