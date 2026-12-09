/**
 * Reverse-lookup linked-threads list for a Pull Request (`listPullRequestLinkedThreads`).
 * Displays each local thread bound to the PR with active-thread highlight, archived state badge,
 * worktree branch indicator, and one-click thread navigation via `useNavigationStore`.
 */
import type { PullRequestLinkedThread } from "@pamu/contracts";
import {
  AlertCircle,
  Archive,
  GitBranch,
  MessageSquareText,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useNavigationStore } from "@/state";

export interface PullRequestLinkedThreadsProps {
  threads: readonly PullRequestLinkedThread[];
  loading: boolean;
  error: string | null;
  activeThreadId: string | null;
  onRetry: () => void;
  onSelectThread: (thread: PullRequestLinkedThread) => void;
}

export interface NavigateToLinkedThreadOptions {
  onBeforeNavigate?: () => void;
  requestWorkspaceSwitch?: (params: {
    fromWorkspaceId: string | null;
    toWorkspaceId: string | null;
    onProceed: () => void;
  }) => boolean;
}

// Navigates directly to a PR-linked local thread via `useNavigationStore`, optionally guarding cross-workspace switches.
export function navigateToPullRequestLinkedThread(
  thread: PullRequestLinkedThread,
  options?: NavigateToLinkedThreadOptions,
): void {
  const nav = useNavigationStore.getState();
  const proceed = () => {
    options?.onBeforeNavigate?.();
    nav.selectThread(thread.threadId, thread.workspaceId ?? undefined);
  };

  if (
    options?.requestWorkspaceSwitch &&
    thread.workspaceId !== null &&
    nav.activeWorkspaceId !== thread.workspaceId
  ) {
    options.requestWorkspaceSwitch({
      fromWorkspaceId: nav.activeWorkspaceId,
      toWorkspaceId: thread.workspaceId,
      onProceed: proceed,
    });
    return;
  }

  proceed();
}

// Renders a single clickable linked-thread item with active, archived, and worktree indicators.
function PullRequestLinkedThreadRow({
  thread,
  isCurrent,
  onSelectThread,
}: {
  thread: PullRequestLinkedThread;
  isCurrent: boolean;
  onSelectThread: (thread: PullRequestLinkedThread) => void;
}) {
  const { t } = useTranslation();
  const displayTitle =
    thread.threadTitle?.trim() || t("pullRequests.linkedThreadUntitled");

  return (
    <button
      type="button"
      data-testid={`pr-linked-thread-${thread.threadId}`}
      aria-current={isCurrent ? "true" : undefined}
      onClick={() => onSelectThread(thread)}
      className={cn(
        "flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isCurrent && "bg-selected",
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <MessageSquareText className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-ui-control font-medium text-foreground">
            {displayTitle}
          </span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {isCurrent && (
            <StatusBadge tone="info">
              {t("pullRequests.linkedThreadCurrentBadge")}
            </StatusBadge>
          )}
          {thread.archived && (
            <StatusBadge tone="neutral" className="gap-1">
              <Archive className="size-3" />
              <span>{t("pullRequests.linkedThreadArchivedBadge")}</span>
            </StatusBadge>
          )}
        </div>
      </div>

      {thread.worktreePath && (
        <div className="flex min-w-0 items-center gap-1 pl-5 text-ui-xs text-muted-foreground">
          <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
          <span className="min-w-0 truncate font-mono">
            {thread.worktreeBranch ?? thread.worktreePath}
          </span>
        </div>
      )}
    </button>
  );
}

// Renders local threads linked to the active Pull Request with one-click thread selection.
export function PullRequestLinkedThreads({
  threads,
  loading,
  error,
  activeThreadId,
  onRetry,
  onSelectThread,
}: PullRequestLinkedThreadsProps) {
  const { t } = useTranslation();

  if (loading && threads.length === 0) {
    return (
      <div
        data-testid="pr-linked-threads-loading"
        className="flex items-center gap-2 px-2 py-2 text-ui-xs text-muted-foreground"
      >
        <Spinner className="size-3.5" />
        <span>{t("pullRequests.linkedThreadsLoading")}</span>
      </div>
    );
  }

  if (error) {
    return (
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid="pr-linked-threads-error"
        icon={<AlertCircle />}
        title={t("pullRequests.linkedThreadsErrorTitle")}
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
        data-testid="pr-linked-threads-empty"
        className="m-0 px-2 py-1.5 text-ui-xs text-muted-foreground"
      >
        {t("pullRequests.linkedThreadsEmpty")}
      </p>
    );
  }

  return (
    <div
      data-testid="pr-linked-threads-section"
      className="flex max-h-40 flex-col gap-0.5 overflow-y-auto"
    >
      {threads.map((thread) => (
        <PullRequestLinkedThreadRow
          key={thread.threadId}
          thread={thread}
          isCurrent={thread.threadId === activeThreadId}
          onSelectThread={onSelectThread}
        />
      ))}
    </div>
  );
}
