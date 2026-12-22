/**
 * Pull Request host event routing and shell-level subscriptions.
 * Connects `gitWorkflowStore` push completions, window focus/visibility refreshes,
 * and decoupled `OPEN_PULL_REQUEST_DIALOG_EVENT` triggers to `pullRequestStore`.
 */
import { useEffect } from "react";
import {
  gitWorkflowStore,
  isOpenPullRequest,
  OPEN_PULL_REQUEST_DIALOG_EVENT,
  type OpenPullRequestDialogDetail,
} from "@/features/workspace/git";
import { useLayoutStore } from "@/state";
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
export function usePullRequestHostSubscriptions(): void {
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
