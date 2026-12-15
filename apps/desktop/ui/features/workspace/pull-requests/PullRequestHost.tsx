/**
 * App-shell level host mounting `GitPullRequestDialog` and synchronizing `pullRequestStore`
 * with `workspaceGitStore` execution-root/branch changes, `gitWorkflowStore` push completions,
 * window focus/visibility refreshes (throttled at 60s), and decoupled `OPEN_PULL_REQUEST_DIALOG_EVENT` triggers.
 */
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  gitWorkflowStore,
  isOpenPullRequest,
  OPEN_PULL_REQUEST_DIALOG_EVENT,
  type OpenPullRequestDialogDetail,
  useWorkspaceGitStore,
} from "@/features/workspace/git";
import { appToast, useLayoutStore, useNavigationStore } from "@/state";
import { GitPullRequestDialog } from "./GitPullRequestDialog";
import {
  getExecutionRootPullRequestSlice,
  pullRequestStore,
} from "./pullRequestStore";

// Routes `OPEN_PULL_REQUEST_DIALOG_EVENT` to either the Changes status popover (for open PRs) or the Create PR dialog.
export function handleOpenPullRequestEvent(
  detail?: OpenPullRequestDialogDetail | null,
): void {
  const state = pullRequestStore.getState();
  const slice = getExecutionRootPullRequestSlice(
    state.byRoot,
    state.activeRootKey,
  );
  const existingPr = slice.status?.pullRequest ?? null;

  if (detail?.preferStatusPopover && isOpenPullRequest(existingPr)) {
    useLayoutStore.getState().openSidePaneTab("changes");
    state.openStatusPopover();
    return;
  }

  void state.openCreatePullRequestDialog();
}

// Subscribes to push completions, window focus/visibility refreshes, and decoupled PR dialog open events.
function usePullRequestHostSubscriptions(): void {
  useEffect(() => {
    const unsubscribePush = gitWorkflowStore.subscribe((next, prev) => {
      const pushSucceeded =
        prev.pushing &&
        !next.pushing &&
        next.pushFailure === null &&
        next.commitPushPartial === null;
      if (pushSucceeded) {
        void pullRequestStore
          .getState()
          .refreshBranchStatus({ forceRefresh: true });
      }
    });

    if (typeof window === "undefined") {
      return unsubscribePush;
    }

    const onOpenPullRequest = (event: Event) => {
      const custom = event as CustomEvent<OpenPullRequestDialogDetail>;
      handleOpenPullRequestEvent(custom.detail);
    };

    const onFocusOrVisible = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void pullRequestStore
        .getState()
        .refreshBranchStatus({ forceRefresh: false });
    };

    window.addEventListener(OPEN_PULL_REQUEST_DIALOG_EVENT, onOpenPullRequest);
    window.addEventListener("focus", onFocusOrVisible);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onFocusOrVisible);
    }

    return () => {
      unsubscribePush();
      window.removeEventListener(
        OPEN_PULL_REQUEST_DIALOG_EVENT,
        onOpenPullRequest,
      );
      window.removeEventListener("focus", onFocusOrVisible);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onFocusOrVisible);
      }
    };
  }, []);
}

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
