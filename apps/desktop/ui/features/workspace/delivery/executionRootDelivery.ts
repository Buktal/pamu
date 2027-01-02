/**
 * Deep `ExecutionRootDelivery` coordinator unifying the three delivery stores (`workspaceGitStore`,
 * `gitWorkflowStore`, and `pullRequestStore`) under a single `ExecutionRoot` binding
 * and direct typed coordination methods across commit, push, and pull-request flows.
 */

import type { PullRequestSnapshot } from "@pamu/contracts";
import { workspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import {
  type GitPushFailureState,
  isOpenPullRequest,
} from "@/features/workspace/git-workflow/gitPushModel";
import { gitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import {
  pullRequestStore,
  selectActiveBranchPullRequest,
  usePullRequestStore,
} from "@/features/workspace/pull-requests/pullRequestStore";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore } from "@/state";

export interface OpenPullRequestActionOptions {
  preferStatusPopover?: boolean;
}

// Reads the cached pull request matching the active execution root and branch directly from `pullRequestStore`.
export function getActiveBranchPullRequest(): PullRequestSnapshot | null {
  return selectActiveBranchPullRequest(pullRequestStore.getState());
}

// React selector hook returning the cached pull request for the active execution root and branch.
export function useActiveBranchPullRequest(): PullRequestSnapshot | null {
  return usePullRequestStore(selectActiveBranchPullRequest);
}

interface DeliveryGitSnapshotInput {
  workspaceId: string | null;
  worktreePath: string | null;
  rootKey: string | null;
  revision: number;
  currentBranch: string | null;
  gitAvailable: boolean;
  hasRemotes: boolean;
  detachedHead: boolean;
  threadId: string | null;
  refreshPullRequest: boolean;
}

// Applies one explicit Git/thread snapshot into `gitWorkflowStore` and `pullRequestStore`.
function applyDeliveryGitSnapshot(input: DeliveryGitSnapshotInput): void {
  gitWorkflowStore.getState().syncWorkspaceGitSnapshot({
    workspaceId: input.workspaceId,
    worktreePath: input.worktreePath,
    rootKey: input.rootKey,
    revision: input.revision,
    currentBranch: input.currentBranch,
  });

  const prStore = pullRequestStore.getState();
  prStore.syncExecutionRoot({
    workspaceId: input.workspaceId,
    worktreePath: input.worktreePath,
    rootKey: input.rootKey,
    branchName: input.currentBranch,
    threadId: input.threadId,
    gitAvailable: input.gitAvailable,
    hasRemotes: input.hasRemotes,
    detachedHead: input.detachedHead,
  });

  if (
    input.refreshPullRequest &&
    input.workspaceId &&
    input.rootKey &&
    input.gitAvailable &&
    input.hasRemotes &&
    !input.detachedHead &&
    input.currentBranch
  ) {
    void prStore.refreshBranchStatus({ forceRefresh: false });
  }
}

// Synchronizes `gitWorkflowStore` and `pullRequestStore` from the current `workspaceGitStore` snapshot.
export function syncDeliveryFromGitSnapshot(
  threadId: string | null,
  options?: { refreshPullRequest?: boolean },
): void {
  const gitState = workspaceGitStore.getState();
  const summary = gitState.status?.summary ?? null;
  applyDeliveryGitSnapshot({
    workspaceId: gitState.workspaceId,
    worktreePath: gitState.worktreePath,
    rootKey: gitState.rootKey,
    revision: gitState.revision,
    currentBranch: summary?.currentBranch ?? null,
    gitAvailable: Boolean(summary?.available),
    hasRemotes: (summary?.remotes.length ?? 0) > 0,
    detachedHead: Boolean(summary?.detachedHead),
    threadId,
    refreshPullRequest: options?.refreshPullRequest !== false,
  });
}

// Binds all delivery stores to one `ExecutionRootTarget` and optional active `threadId`.
export async function bindExecutionRootDelivery(
  executionRoot: ExecutionRootTarget | null,
  threadId: string | null = null,
): Promise<void> {
  await workspaceGitStore.getState().bindExecutionRoot(executionRoot);
  syncDeliveryFromGitSnapshot(threadId, { refreshPullRequest: false });
}

// Opens the local Commit dialog for the active execution root.
export function openCommitDialog(): void {
  gitWorkflowStore.getState().openCommitDialog();
}

// Opens the controlled remote Push dialog for the active execution root.
export async function openPushDialog(options?: {
  remoteOverride?: string | null;
  preserveFailure?: GitPushFailureState | null;
}): Promise<void> {
  await gitWorkflowStore.getState().openPushDialog(options);
}

// Opens the Changes side pane and reveals the active branch's Pull Request status & checks popover.
export function openPullRequestStatusInChangesPane(): void {
  useNavigationStore.getState().setActiveView("home");
  useLayoutStore.getState().openSidePaneTab("changes");
  pullRequestStore.getState().openStatusPopover();
}

// Opens either the Changes PR status popover (when an open PR exists and preferred) or the Create PR dialog.
export async function openPullRequestAction(
  options?: OpenPullRequestActionOptions,
): Promise<void> {
  const existingPr = getActiveBranchPullRequest();
  if (options?.preferStatusPopover && isOpenPullRequest(existingPr)) {
    openPullRequestStatusInChangesPane();
    return;
  }
  await pullRequestStore.getState().openCreatePullRequestDialog();
}

// Closes `GitPushDialog` and continues directly into the PR status popover or Create PR dialog.
export async function handoffFromPushToPullRequest(): Promise<void> {
  const preferStatusPopover = isOpenPullRequest(getActiveBranchPullRequest());
  gitWorkflowStore.getState().closePushDialog();
  await openPullRequestAction({ preferStatusPopover });
}

// Closes `GitPullRequestDialog` while preserving its draft and hands off directly to `GitPushDialog`.
export async function handoffFromPullRequestToPush(): Promise<void> {
  pullRequestStore.getState().closePullRequestDialog({ preserveDraft: true });
  await gitWorkflowStore.getState().openPushDialog();
}

// Pushes the branch inline from the PR dialog, refreshes Git status, and completes PR creation.
export async function pushAndCreatePullRequestAndRefreshGit(): Promise<boolean> {
  const ok = await pullRequestStore.getState().pushAndCreatePullRequest();
  void workspaceGitStore
    .getState()
    .refreshStatus({ silent: true, invalidateDiffs: false });
  return ok;
}

// Executes remote push and immediately forces a branch Pull Request status refresh on success.
export async function submitPushAndRefreshPullRequest(): Promise<boolean> {
  const ok = await gitWorkflowStore.getState().submitPush();
  if (ok) {
    void pullRequestStore
      .getState()
      .refreshBranchStatus({ forceRefresh: true });
  }
  return ok;
}

// Refreshes branch PR status after a commit-and-push action settles cleanly without partial failure.
function refreshPullRequestIfPushSettled(ok: boolean): void {
  const state = gitWorkflowStore.getState();
  if (
    ok &&
    !state.pushDialogOpen &&
    state.commitPushPartial === null &&
    state.pushFailure === null
  ) {
    void pullRequestStore
      .getState()
      .refreshBranchStatus({ forceRefresh: true });
  }
}

// Executes Commit & Push and refreshes branch PR status when the remote push completes directly.
export async function submitCommitAndPushAndRefreshPullRequest(): Promise<boolean> {
  const ok = await gitWorkflowStore.getState().submitCommitAndPush();
  refreshPullRequestIfPushSettled(ok);
  return ok;
}

// Retries a partial-success Commit & Push and refreshes branch PR status upon completion.
export async function retryCommitPushAndRefreshPullRequest(): Promise<boolean> {
  const ok = await gitWorkflowStore.getState().retryCommitPush();
  refreshPullRequestIfPushSettled(ok);
  return ok;
}

// Reads delivery-relevant fields from `workspaceGitStore` for equality-checked sync subscriptions.
function readDeliveryGitFields() {
  const gitState = workspaceGitStore.getState();
  const summary = gitState.status?.summary ?? null;
  return {
    workspaceId: gitState.workspaceId,
    worktreePath: gitState.worktreePath,
    rootKey: gitState.rootKey,
    revision: gitState.revision,
    currentBranch: summary?.currentBranch ?? null,
    gitAvailable: Boolean(summary?.available),
    hasRemotes: (summary?.remotes.length ?? 0) > 0,
    detachedHead: Boolean(summary?.detachedHead),
  };
}

// Subscribes `gitWorkflowStore` and `pullRequestStore` synchronously to `workspaceGitStore`,
// active thread changes, and window focus/visibility refreshes; returns an idempotent disposer.
export function subscribeExecutionRootDeliverySync(): () => void {
  let lastGit = readDeliveryGitFields();
  let lastThreadId = useNavigationStore.getState().activeThreadId;

  const syncFromCurrent = (refreshPullRequest: boolean) => {
    const nextGit = readDeliveryGitFields();
    const nextThreadId = useNavigationStore.getState().activeThreadId;
    lastGit = nextGit;
    lastThreadId = nextThreadId;
    applyDeliveryGitSnapshot({
      ...nextGit,
      threadId: nextThreadId,
      refreshPullRequest,
    });
  };

  syncFromCurrent(true);
  if (lastThreadId) {
    void pullRequestStore.getState().loadThreadPullRequests(lastThreadId);
  }

  const stopGit = workspaceGitStore.subscribe(() => {
    const next = readDeliveryGitFields();
    if (
      next.workspaceId === lastGit.workspaceId &&
      next.worktreePath === lastGit.worktreePath &&
      next.rootKey === lastGit.rootKey &&
      next.revision === lastGit.revision &&
      next.currentBranch === lastGit.currentBranch &&
      next.gitAvailable === lastGit.gitAvailable &&
      next.hasRemotes === lastGit.hasRemotes &&
      next.detachedHead === lastGit.detachedHead
    ) {
      return;
    }
    syncFromCurrent(true);
  });

  const stopNav = useNavigationStore.subscribe((next) => {
    const nextThreadId = next.activeThreadId;
    if (nextThreadId === lastThreadId) return;
    syncFromCurrent(true);
    if (nextThreadId) {
      void pullRequestStore.getState().loadThreadPullRequests(nextThreadId);
    }
  });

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
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocusOrVisible);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onFocusOrVisible);
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    stopGit();
    stopNav();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocusOrVisible);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    }
  };
}
