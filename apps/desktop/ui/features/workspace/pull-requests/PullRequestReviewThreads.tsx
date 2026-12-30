/**
 * Unresolved inline pull-request review threads list rendered inside `PullRequestStatusPopover`.
 * Displays file path, line number, outdated badge, author/body for each comment, and a per-thread
 * "Send to agent" button guarded by active-thread availability and busy state.
 */
import type { PullRequestReviewThread } from "@pamu/contracts";
import { AlertCircle, RefreshCw, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import {
  type AgentDispatchAvailability,
  formatReviewThreadLocation,
} from "./pullRequestAgentActions";

export interface PullRequestReviewThreadsProps {
  threads: readonly PullRequestReviewThread[];
  loading: boolean;
  error: string | null;
  truncated: boolean;
  agentAvailability: AgentDispatchAvailability;
  onRetry: () => void;
  onSendThreadToAgent?: (thread: PullRequestReviewThread) => void;
}

// Renders a Send-to-agent button with an explanatory tooltip whenever disabled.
function SendThreadButton({
  thread,
  agentAvailability,
  onSendThreadToAgent,
}: {
  thread: PullRequestReviewThread;
  agentAvailability: AgentDispatchAvailability;
  onSendThreadToAgent: (thread: PullRequestReviewThread) => void;
}) {
  const { t } = useTranslation();
  const button = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      data-testid={`pr-review-thread-send-${thread.id}`}
      disabled={agentAvailability.disabled}
      onClick={() => onSendThreadToAgent(thread)}
      className="shrink-0 gap-1"
    >
      <Sparkles className="size-3" />
      <span>{t("pullRequests.sendToAgentAction")}</span>
    </Button>
  );

  if (!agentAvailability.disabled || !agentAvailability.reasonKey) {
    return button;
  }

  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
        {button}
      </TooltipTrigger>
      <AppTooltipContent side="top">
        <span className="text-sm">{t(agentAvailability.reasonKey)}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Renders one unresolved review thread card with file:line header, comments, and agent dispatch.
function PullRequestReviewThreadCard({
  thread,
  agentAvailability,
  onSendThreadToAgent,
}: {
  thread: PullRequestReviewThread;
  agentAvailability: AgentDispatchAvailability;
  onSendThreadToAgent?: (thread: PullRequestReviewThread) => void;
}) {
  const { t } = useTranslation();
  const location = formatReviewThreadLocation(thread);

  return (
    <li
      data-testid={`pr-review-thread-${thread.id}`}
      className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-surface-recessed p-2"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="min-w-0 truncate font-mono text-xs font-medium text-foreground">
            {location}
          </span>
          {thread.isOutdated && (
            <StatusBadge tone="neutral" className="shrink-0">
              {t("pullRequests.reviewThreadOutdatedBadge")}
            </StatusBadge>
          )}
        </div>
        {onSendThreadToAgent && (
          <SendThreadButton
            thread={thread}
            agentAvailability={agentAvailability}
            onSendThreadToAgent={onSendThreadToAgent}
          />
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        {thread.comments.map((comment) => (
          <div key={comment.id} className="flex flex-col gap-0.5 text-xs">
            <span className="font-medium text-muted-foreground">
              {comment.authorName?.trim() || `@${comment.authorLogin}`}
            </span>
            <p className="m-0 whitespace-pre-wrap break-words text-xs text-foreground">
              {comment.body}
            </p>
          </div>
        ))}
      </div>
    </li>
  );
}

// Renders unresolved PR review threads with loading, error+retry, empty, and scrollable list states.
export function PullRequestReviewThreads({
  threads,
  loading,
  error,
  truncated,
  agentAvailability,
  onRetry,
  onSendThreadToAgent,
}: PullRequestReviewThreadsProps) {
  const { t } = useTranslation();

  if (loading && threads.length === 0) {
    return (
      <div
        data-testid="pr-review-threads-loading"
        className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground"
      >
        <AppSpinner className="size-3.5 shrink-0" />
        <span>{t("pullRequests.reviewThreadsLoading")}</span>
      </div>
    );
  }

  if (error && threads.length === 0) {
    return (
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid="pr-review-threads-error"
        icon={<AlertCircle />}
        title={t("pullRequests.reviewThreadsErrorTitle")}
        description={error}
        action={
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            <RefreshCw />
            <span>{t("pullRequests.linkedThreadsRetry")}</span>
          </Button>
        }
      />
    );
  }

  if (threads.length === 0) {
    return (
      <p
        data-testid="pr-review-threads-empty"
        className="m-0 px-2 py-1 text-xs text-muted-foreground"
      >
        {t("pullRequests.reviewThreadsEmpty")}
      </p>
    );
  }

  return (
    <div data-testid="pr-review-threads-list" className="flex flex-col gap-1.5">
      <ul className="m-0 flex max-h-48 list-none flex-col gap-1.5 overflow-y-auto p-0">
        {threads.map((thread) => (
          <PullRequestReviewThreadCard
            key={thread.id}
            thread={thread}
            agentAvailability={agentAvailability}
            onSendThreadToAgent={onSendThreadToAgent}
          />
        ))}
      </ul>
      {truncated && (
        <p className="m-0 px-1 text-xs text-subtle-foreground">
          {t("pullRequests.reviewThreadsTruncatedNotice", {
            count: threads.length,
          })}
        </p>
      )}
    </div>
  );
}
