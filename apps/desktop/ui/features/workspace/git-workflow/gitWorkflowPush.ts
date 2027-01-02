/**
 * Remote push and "Commit & Push" action builders for `gitWorkflowStore`.
 * Encapsulates push preview generation tracking, remote switching, default-branch safety gating,
 * active `operationId` cancellation, dismissal locks, and post-commit partial-success recovery.
 */
import type { GitPushBranchResult, GitPushPreview } from "@pamu/contracts";
import type { StoreApi } from "zustand/vanilla";
import {
  cancelGitPush,
  commitGitChanges,
  previewGitPush,
  pushGitBranch,
} from "@/agent/client";
import type { WorkspaceGitStoreState } from "@/features/workspace/git/workspaceGitStore";
import i18n, { extractErrorMessage, formatCommandFailureParts } from "@/i18n";
import { createClientId } from "@/lib/utils";
import { appToast } from "@/state";
import {
  canCommitAndPush,
  evaluatePushSubmitGuard,
  type GitPushFailureState,
  isCommitTargetDefaultBranch,
  mapCommandFailureCodeToPushFailureKind,
  resolvePushFailureCopyKeys,
} from "./gitPushModel";
import {
  evaluateCommitAmendEligibility,
  evaluateCommitSubmitGuard,
} from "./gitWorkflowModel";
import {
  commitBlockReasonToErrorKey,
  EMPTY_PUSH_STATE,
  type GitWorkflowStoreState,
  invalidateGitWorkflowQueries,
  notifyGitWorkflowSuccess,
} from "./gitWorkflowState";

export interface PushActionBuilderContext {
  set: StoreApi<GitWorkflowStoreState>["setState"];
  get: StoreApi<GitWorkflowStoreState>["getState"];
  gitStore: StoreApi<WorkspaceGitStoreState>;
  activeExecutionRoot: () => {
    workspaceId: string;
    worktreePath: string | null;
  } | null;
  getWorkspaceGen: () => number;
}

interface PushRuntimeContext extends PushActionBuilderContext {
  bumpPreviewGen: () => number;
  getPreviewGen: () => number;
}

interface PostCommitPushParams {
  root: { workspaceId: string; worktreePath: string | null };
  commitOid: string;
  shortOid: string;
  committedBranch: string | null;
  confirmDefaultBranch: boolean;
  expectedWsGen: number;
  isRetry: boolean;
}

// Generates a unique client operation ID for controlled push cancellation before the RPC settles.
function createPushOperationId(): string {
  return createClientId("push");
}

// Builds a structured push failure payload from an unsuccessful `GitPushBranchResult`.
function failureFromPushResult(
  result: GitPushBranchResult,
): GitPushFailureState {
  return {
    kind: result.failureKind ?? "unknown",
    message: result.message,
    outputExcerpt: result.outputExcerpt,
    outputTruncated: result.outputTruncated,
    errorId: null,
  };
}

// Decodes a thrown IPC/transport error into a structured `GitPushFailureState` with optional Error ID.
function failureFromUnknownError(error: unknown): GitPushFailureState {
  const parts = formatCommandFailureParts(error);
  return {
    kind: mapCommandFailureCodeToPushFailureKind(parts.code),
    message: parts.message,
    outputExcerpt: null,
    outputTruncated: false,
    errorId: parts.errorId,
  };
}

// Clears active push state and records a preserved partial-success commit+push failure.
function recordCommitPushPartialFailure(
  set: StoreApi<GitWorkflowStoreState>["setState"],
  params: {
    commitOid: string;
    shortOid: string;
    branchName: string | null;
    failure: GitPushFailureState;
  },
): void {
  set({
    mutationPending: false,
    pushing: false,
    cancellingPush: false,
    activePushOperationId: null,
    commitPushPartial: params,
  });
}

// Loads a fresh push preview with workspace and request generation guards.
async function fetchPushPreview(
  ctx: PushRuntimeContext,
  remoteOverride?: string | null,
): Promise<GitPushPreview | null> {
  const root = ctx.activeExecutionRoot();
  if (!root) {
    ctx.set({ pushPreviewLoading: false, pushPreview: null });
    return null;
  }

  const expectedWsGen = ctx.getWorkspaceGen();
  const expectedPreviewGen = ctx.bumpPreviewGen();
  ctx.set({
    pushPreviewLoading: true,
    pushPreviewError: null,
    pushPreviewErrorId: null,
  });

  try {
    const preview = await previewGitPush({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      remoteOverride: remoteOverride ?? null,
    });
    if (
      ctx.getWorkspaceGen() !== expectedWsGen ||
      ctx.getPreviewGen() !== expectedPreviewGen
    ) {
      return null;
    }
    ctx.set({
      pushPreview: preview,
      pushPreviewLoading: false,
      pushPreviewError: null,
      pushPreviewErrorId: null,
      selectedRemote: preview.remoteName ?? remoteOverride ?? null,
      confirmDefaultBranch: false,
    });
    return preview;
  } catch (error) {
    if (
      ctx.getWorkspaceGen() !== expectedWsGen ||
      ctx.getPreviewGen() !== expectedPreviewGen
    ) {
      return null;
    }
    const parts = formatCommandFailureParts(error);
    ctx.set({
      pushPreviewLoading: false,
      pushPreviewError: parts.message,
      pushPreviewErrorId: parts.errorId,
    });
    return null;
  }
}

// Fetches push preview after a local commit and either redirects default branches or returns a pushable preview.
async function resolvePostCommitPreview(
  ctx: PushRuntimeContext,
  params: PostCommitPushParams,
): Promise<
  | { outcome: "ready"; preview: GitPushPreview }
  | { outcome: "redirected_default" }
  | { outcome: "failed" }
> {
  const { root, commitOid, shortOid, committedBranch, expectedWsGen, isRetry } =
    params;

  let preview: GitPushPreview;
  try {
    preview = await previewGitPush({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      remoteOverride: null,
    });
  } catch (error) {
    if (ctx.getWorkspaceGen() !== expectedWsGen) return { outcome: "failed" };
    ctx.set({
      mutationPending: false,
      pushing: false,
      commitPushPartial: {
        commitOid,
        shortOid,
        branchName: committedBranch,
        failure: failureFromUnknownError(error),
      },
    });
    return { outcome: "failed" };
  }

  if (ctx.getWorkspaceGen() !== expectedWsGen) return { outcome: "failed" };

  // Never bypass default-branch protection unless explicitly confirmed inline in GitCommitDialog.
  if (
    preview.available &&
    preview.isDefaultBranch &&
    !params.confirmDefaultBranch
  ) {
    ctx.set({
      mutationPending: false,
      commitDialogOpen: false,
      commitConfirmDefaultBranch: false,
      commitPushPartial: null,
      ...EMPTY_PUSH_STATE,
      pushDialogOpen: true,
      pushPreview: preview,
      selectedRemote: preview.remoteName,
      confirmDefaultBranch: false,
    });
    if (!isRetry) {
      notifyGitWorkflowSuccess("git.commitSuccess", { shortOid });
    }
    return { outcome: "redirected_default" };
  }

  if (!preview.available || !preview.localBranch || !preview.remoteName) {
    ctx.set({
      mutationPending: false,
      pushing: false,
      commitPushPartial: {
        commitOid,
        shortOid,
        branchName: committedBranch ?? preview.localBranch,
        failure: {
          kind: preview.failureKind ?? "unknown",
          message: preview.message,
          outputExcerpt: null,
          outputTruncated: false,
          errorId: null,
        },
      },
    });
    return { outcome: "failed" };
  }

  return { outcome: "ready", preview };
}

// Runs the controlled push after a local commit, preserving partial-success state if remote delivery fails.
async function executePostCommitPush(
  ctx: PushRuntimeContext,
  params: PostCommitPushParams,
): Promise<boolean> {
  const resolved = await resolvePostCommitPreview(ctx, params);
  if (resolved.outcome === "redirected_default") return true;
  if (resolved.outcome === "failed") return false;

  const { root, commitOid, shortOid, committedBranch, expectedWsGen, isRetry } =
    params;
  const { preview } = resolved;
  const localBranch = preview.localBranch as string;
  const remoteName = preview.remoteName as string;
  const operationId = createPushOperationId();

  ctx.set({
    pushing: true,
    cancellingPush: false,
    activePushOperationId: operationId,
  });

  try {
    const pushResult = await pushGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      operationId,
      expectedBranch: localBranch,
      remoteName,
      setUpstream: preview.setUpstream,
      confirmDefaultBranch: preview.isDefaultBranch
        ? params.confirmDefaultBranch
        : false,
    });
    if (ctx.getWorkspaceGen() !== expectedWsGen) return false;

    await ctx.gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: false });
    if (ctx.getWorkspaceGen() !== expectedWsGen) return false;

    if (!pushResult.ok) {
      recordCommitPushPartialFailure(ctx.set, {
        commitOid,
        shortOid,
        branchName: committedBranch ?? localBranch,
        failure: failureFromPushResult(pushResult),
      });
      return false;
    }

    ctx.set({
      mutationPending: false,
      pushing: false,
      cancellingPush: false,
      activePushOperationId: null,
      commitDialogOpen: false,
      commitConfirmDefaultBranch: false,
      commitPushPartial: null,
    });
    invalidateGitWorkflowQueries();
    notifyGitWorkflowSuccess(
      isRetry ? "git.pushSuccessNotice" : "git.commitAndPushSuccess",
      {
        shortOid,
        branch: pushResult.localBranch ?? localBranch,
        remote: pushResult.remoteName ?? remoteName,
      },
    );
    return true;
  } catch (error) {
    if (ctx.getWorkspaceGen() !== expectedWsGen) return false;
    recordCommitPushPartialFailure(ctx.set, {
      commitOid,
      shortOid,
      branchName: committedBranch ?? localBranch,
      failure: failureFromUnknownError(error),
    });
    return false;
  }
}

// Executes a controlled non-force `pushGitBranch` operation with cancellation support and structured failure capture.
async function executeSubmitPush(ctx: PushRuntimeContext): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  if (!root) return false;

  const state = ctx.get();
  const guard = evaluatePushSubmitGuard({
    preview: state.pushPreview,
    confirmDefaultBranch: state.confirmDefaultBranch,
    pushing: state.pushing,
    previewLoading: state.pushPreviewLoading,
  });
  const preview = state.pushPreview;
  const localBranch = preview?.localBranch ?? null;
  if (!guard.canSubmit || !preview || !localBranch) {
    return false;
  }

  const targetRemote = state.selectedRemote ?? preview.remoteName;
  const operationId = createPushOperationId();
  const expectedWsGen = ctx.getWorkspaceGen();

  ctx.set({
    pushing: true,
    cancellingPush: false,
    activePushOperationId: operationId,
    pushResult: null,
    pushFailure: null,
  });

  try {
    const result = await pushGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      operationId,
      expectedBranch: localBranch,
      remoteName: targetRemote,
      setUpstream: preview.setUpstream,
      confirmDefaultBranch: preview.isDefaultBranch
        ? state.confirmDefaultBranch
        : false,
    });
    if (ctx.getWorkspaceGen() !== expectedWsGen) {
      return notifyStaleWorkspacePushOutcome(result, localBranch, targetRemote);
    }

    await ctx.gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: false });
    if (ctx.getWorkspaceGen() !== expectedWsGen) {
      return notifyStaleWorkspacePushOutcome(result, localBranch, targetRemote);
    }

    if (!result.ok) {
      const failure = failureFromPushResult(result);
      const wasBackgrounded = !ctx.get().pushDialogOpen;
      ctx.set({
        pushing: false,
        cancellingPush: false,
        activePushOperationId: null,
        pushResult: null,
        pushFailure: failure,
      });
      if (wasBackgrounded) {
        notifyBackgroundPushFailure(failure);
      }
      return false;
    }

    ctx.set({
      pushing: false,
      cancellingPush: false,
      activePushOperationId: null,
      pushResult: result,
      pushFailure: null,
    });
    invalidateGitWorkflowQueries();
    notifyGitWorkflowSuccess("git.pushSuccessNotice", {
      branch: result.localBranch ?? localBranch,
      remote: result.remoteName ?? targetRemote ?? "",
    });
    return true;
  } catch (error) {
    const failure = failureFromUnknownError(error);
    if (ctx.getWorkspaceGen() !== expectedWsGen) {
      notifyBackgroundPushFailure(failure);
      return false;
    }
    const wasBackgrounded = !ctx.get().pushDialogOpen;
    ctx.set({
      pushing: false,
      cancellingPush: false,
      activePushOperationId: null,
      pushResult: null,
      pushFailure: failure,
    });
    if (wasBackgrounded) {
      notifyBackgroundPushFailure(failure);
    }
    return false;
  }
}

// Emits a completion or failure toast when a backgrounded push settles after switching execution roots.
function notifyStaleWorkspacePushOutcome(
  result: GitPushBranchResult,
  localBranch: string,
  targetRemote: string | null,
): boolean {
  if (result.ok) {
    invalidateGitWorkflowQueries();
    notifyGitWorkflowSuccess("git.pushSuccessNotice", {
      branch: result.localBranch ?? localBranch,
      remote: result.remoteName ?? targetRemote ?? "",
    });
    return true;
  }
  notifyBackgroundPushFailure(failureFromPushResult(result));
  return false;
}

// Emits a toast when a backgrounded push settles unsuccessfully so the outcome is never silent.
function notifyBackgroundPushFailure(failure: GitPushFailureState): void {
  if (failure.kind === "cancelled") {
    appToast.info(String(i18n.t("git.pushFailureCancelledTitle")));
    return;
  }
  const fallbackTitle = String(
    i18n.t(resolvePushFailureCopyKeys(failure.kind).titleKey),
  );
  const reason = failure.message?.trim() || fallbackTitle;
  appToast.error(String(i18n.t("git.pushBackgroundFailedNotice", { reason })));
}

// Commits local changes and immediately pushes (or hands off to GitPushDialog on default branch).
async function executeSubmitCommitAndPush(
  ctx: PushRuntimeContext,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  if (!root) return false;

  const state = ctx.get();
  const gitState = ctx.gitStore.getState();
  const amendEligibility = evaluateCommitAmendEligibility(
    gitState.status?.summary ?? null,
  );
  if (state.commitAmend && amendEligibility.isHeadPushed) {
    ctx.set({
      commitErrorKey: "git.commitAmendPushedWarning",
      commitError: null,
    });
    return false;
  }
  const guard = evaluateCommitSubmitGuard({
    status: gitState.status,
    includeUnstaged: state.commitIncludeUnstaged,
    message: state.commitMessageDraft,
    pending: state.mutationPending || state.pushing,
    amend: state.commitAmend,
  });
  if (!guard.canSubmit) {
    const errorKey = commitBlockReasonToErrorKey(guard.blockReason);
    if (errorKey) {
      ctx.set({ commitErrorKey: errorKey, commitError: null });
    }
    return false;
  }
  if (!canCommitAndPush(gitState.status?.summary ?? null)) {
    return false;
  }
  const onDefaultBranch = isCommitTargetDefaultBranch(
    gitState.status?.summary ?? null,
  );
  if (onDefaultBranch && !state.commitConfirmDefaultBranch) {
    ctx.set({
      commitErrorKey: "git.commitAndPushDisabledDefaultBranch",
      commitError: null,
    });
    return false;
  }
  const confirmDefaultBranch =
    onDefaultBranch && state.commitConfirmDefaultBranch;

  const expectedWsGen = ctx.getWorkspaceGen();
  ctx.set({
    mutationPending: true,
    commitErrorKey: null,
    commitError: null,
    commitPushPartial: null,
  });

  let commitOid: string;
  let committedBranch: string | null;
  try {
    const commitResult = await commitGitChanges({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      message: state.commitMessageDraft,
      includeUnstaged: state.commitIncludeUnstaged,
      paths: null,
      amend: state.commitAmend,
    });
    if (ctx.getWorkspaceGen() !== expectedWsGen) return false;
    commitOid = commitResult.commitOid;
    committedBranch = commitResult.branch;
  } catch (error) {
    if (ctx.getWorkspaceGen() !== expectedWsGen) return false;
    ctx.set({
      mutationPending: false,
      commitErrorKey: null,
      commitError: extractErrorMessage(error),
    });
    return false;
  }

  ctx.set({
    commitMessageDraft: "",
    commitErrorKey: null,
    commitError: null,
    branchesResult: null,
  });
  await ctx.gitStore
    .getState()
    .refreshStatus({ silent: true, invalidateDiffs: true });
  if (ctx.getWorkspaceGen() !== expectedWsGen) return false;
  invalidateGitWorkflowQueries();

  return await executePostCommitPush(ctx, {
    root,
    commitOid,
    shortOid: commitOid.slice(0, 7),
    committedBranch,
    confirmDefaultBranch,
    expectedWsGen,
    isRetry: false,
  });
}

// Retries the remote push after a partial-success Commit & Push without creating a duplicate commit.
async function executeRetryCommitPush(
  ctx: PushRuntimeContext,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  const partial = ctx.get().commitPushPartial;
  if (!root || !partial || ctx.get().mutationPending || ctx.get().pushing) {
    return false;
  }
  const expectedWsGen = ctx.getWorkspaceGen();
  const confirmDefaultBranch = ctx.get().commitConfirmDefaultBranch;
  ctx.set({ mutationPending: true, commitErrorKey: null, commitError: null });
  return await executePostCommitPush(ctx, {
    root,
    commitOid: partial.commitOid,
    shortOid: partial.shortOid,
    committedBranch: partial.branchName,
    confirmDefaultBranch,
    expectedWsGen,
    isRetry: true,
  });
}

// Builds the push dialog and "Commit & Push" actions bound to `gitWorkflowStore`.
export function createPushWorkflowActions(context: PushActionBuilderContext) {
  let pushPreviewGen = 0;

  const ctx: PushRuntimeContext = {
    ...context,
    bumpPreviewGen: () => {
      pushPreviewGen += 1;
      return pushPreviewGen;
    },
    getPreviewGen: () => pushPreviewGen,
  };

  return {
    // Opens the host-mounted Push dialog (or re-displays the live modal if a push is running in the background).
    openPushDialog: async (options?: {
      remoteOverride?: string | null;
      preserveFailure?: GitPushFailureState | null;
    }) => {
      if (ctx.get().pushing) {
        ctx.set({
          commitDialogOpen: false,
          createBranchOpen: false,
          pushDialogOpen: true,
        });
        return;
      }
      ctx.set({
        commitDialogOpen: false,
        createBranchOpen: false,
        commitPushPartial: null,
        ...EMPTY_PUSH_STATE,
        pushDialogOpen: true,
        selectedRemote: options?.remoteOverride ?? null,
        pushFailure: options?.preserveFailure ?? null,
      });
      await fetchPushPreview(ctx, options?.remoteOverride ?? null);
    },

    // Closes the Push dialog, allowing an active push to keep running in the background instead of locking the UI.
    closePushDialog: () => {
      if (ctx.get().pushing) {
        ctx.set({ pushDialogOpen: false });
        return;
      }
      ctx.bumpPreviewGen();
      ctx.set({ ...EMPTY_PUSH_STATE });
    },

    // Refreshes the push verification preview for the selected or overridden remote.
    refreshPushPreview: async (remoteOverride?: string | null) => {
      if (ctx.get().pushing) return;
      const targetRemote =
        remoteOverride !== undefined
          ? remoteOverride
          : ctx.get().selectedRemote;
      await fetchPushPreview(ctx, targetRemote);
    },

    // Switches target remote in the Push dialog and refetches the preview immediately.
    selectPushRemote: async (remoteName: string) => {
      if (ctx.get().pushing) return;
      ctx.set({
        selectedRemote: remoteName,
        confirmDefaultBranch: false,
        pushResult: null,
        pushFailure: null,
      });
      await fetchPushPreview(ctx, remoteName);
    },

    // Updates the mandatory confirmation checkbox state when pushing to the default branch.
    setConfirmDefaultBranch: (confirmed: boolean) =>
      ctx.set({ confirmDefaultBranch: confirmed }),

    // Safely switches from the default-branch push warning directly to Create Branch.
    switchFromPushToCreateBranch: () => {
      if (ctx.get().pushing) return;
      ctx.bumpPreviewGen();
      ctx.set({
        ...EMPTY_PUSH_STATE,
        createBranchOpen: true,
        createBranchErrorKey: null,
        createBranchErrorDetail: null,
      });
    },

    // Executes a controlled non-force `pushGitBranch` operation with cancellation support and structured failure capture.
    submitPush: () => executeSubmitPush(ctx),

    // Requests cancellation of the currently in-flight remote push via its active operationId.
    cancelActivePush: async () => {
      const state = ctx.get();
      if (
        !state.pushing ||
        !state.activePushOperationId ||
        state.cancellingPush
      ) {
        return false;
      }
      ctx.set({ cancellingPush: true });
      try {
        return await cancelGitPush(state.activePushOperationId);
      } catch {
        ctx.set({ cancellingPush: false });
        return false;
      }
    },

    // Commits local changes and immediately pushes (or hands off to GitPushDialog on default branch).
    submitCommitAndPush: () => executeSubmitCommitAndPush(ctx),

    // Retries the remote push after a partial-success Commit & Push without creating a duplicate commit.
    retryCommitPush: () => executeRetryCommitPush(ctx),

    // Transitions from a partial-success Commit & Push banner into the full Push Review dialog.
    openPushDialogFromCommitPartial: async () => {
      const partial = ctx.get().commitPushPartial;
      if (ctx.get().pushing) return;
      await ctx.get().openPushDialog({
        preserveFailure: partial?.failure ?? null,
      });
    },
  };
}
