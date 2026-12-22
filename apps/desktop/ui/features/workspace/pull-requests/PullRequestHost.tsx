/**
 * App-shell level host mounting `GitPullRequestDialog` and synchronizing `pullRequestStore`
 * with `workspaceGitStore` execution-root/branch changes, `gitWorkflowStore` push completions,
 * window focus/visibility refreshes (throttled at 60s), and decoupled `OPEN_PULL_REQUEST_DIALOG_EVENT` triggers.
 */
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceGitStore } from "@/features/workspace/git";
import { appToast, useNavigationStore } from "@/state";
import { GitPullRequestDialog } from "./GitPullRequestDialog";
import { pullRequestStore } from "./pullRequestStore";
import {
  handleOpenPullRequestEvent,
  usePullRequestHostSubscriptions,
} from "./usePullRequestHost";

export { handleOpenPullRequestEvent };

// Mounts shell-level Pull Request synchronization and `GitPullRequestDialog` inside `ShellDialogsHost`.
export function PullRequestHost() {
  const { t } = useTranslation();
  const workspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const worktreePath = useWorkspaceGitStore((state) => state.worktreePath);
  const rootKey = useWorkspaceGitStore((state) => state.rootKey);
  const statusSummary = useWorkspaceGitStore(
    (state) => state.status?.summary ?? null,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);

  const currentBranch = statusSummary?.currentBranch ?? null;
  const gitAvailable = Boolean(statusSummary?.available);
  const hasRemotes = (statusSummary?.remotes.length ?? 0) > 0;
  const detachedHead = Boolean(statusSummary?.detachedHead);

  // Syncs active ExecutionRoot, branch, and thread context and triggers throttled PR status lookup.
  useEffect(() => {
    const store = pullRequestStore.getState();
    store.syncExecutionRoot({
      workspaceId,
      worktreePath,
      rootKey,
      branchName: currentBranch,
      threadId: activeThreadId,
      gitAvailable,
      hasRemotes,
      detachedHead,
    });
    if (
      workspaceId &&
      rootKey &&
      gitAvailable &&
      hasRemotes &&
      !detachedHead &&
      currentBranch
    ) {
      void store.refreshBranchStatus({ forceRefresh: false });
    }
  }, [
    activeThreadId,
    currentBranch,
    detachedHead,
    gitAvailable,
    hasRemotes,
    rootKey,
    workspaceId,
    worktreePath,
  ]);

  // Loads forward-linked pull requests once whenever the active thread changes.
  useEffect(() => {
    if (activeThreadId) {
      void pullRequestStore.getState().loadThreadPullRequests(activeThreadId);
    }
  }, [activeThreadId]);

  // Wires localized PR creation notices into the shell notice store.
  useEffect(() => {
    pullRequestStore.getState().setCallbacks({
      onPullRequestCreated: (result) => {
        const key =
          result.outcome === "opened_existing"
            ? "pullRequests.openExistingNotice"
            : "pullRequests.createSuccessNotice";
        appToast.success(t(key, { number: result.pullRequest.number }));
      },
    });
    return () => {
      pullRequestStore.getState().setCallbacks({});
    };
  }, [t]);

  usePullRequestHostSubscriptions();

  return <GitPullRequestDialog />;
}
