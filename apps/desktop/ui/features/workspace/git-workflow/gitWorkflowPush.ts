/**
 * Remote push and "Commit & Push" action builders for `gitWorkflowStore`.
 * Encapsulates push preview generation tracking, remote switching, default-branch safety gating,
 * active `operationId` cancellation, dismissal locks, and post-commit partial-success recovery.
 */
import type { GitPushBranchResult, GitPushPreview } from "@pamu/contracts";
import type { StoreApi } from "zustand/vanilla";
import {
  cancelGitPush as defaultCancelGitPush,
  previewGitPush as defaultPreviewGitPush,
  pushGitBranch as defaultPushGitBranch,
} from "@/agent/client";
import { isWriteLeaseBusyError } from "@/features/workspace/git/gitModel";
import type { WorkspaceGitStoreState } from "@/features/workspace/git/workspaceGitStore";
import { extractErrorMessage, formatCommandFailureParts } from "@/i18n";
import {
  canCommitAndPush,
  evaluatePushSubmitGuard,
  type GitPushFailureState,
  mapCommandFailureCodeToPushFailureKind,
} from "./gitPushModel";
import { evaluateCommitSubmitGuard } from "./gitWorkflowModel";
import {
  commitBlockReasonToErrorKey,
  EMPTY_PUSH_STATE,
  type GitWorkflowCallbacks,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
} from "./gitWorkflowState";

export interface PushActionBuilderDeps {
  set: StoreApi<GitWorkflowStoreState>["setState"];
  get: StoreApi<GitWorkflowStoreState>["getState"];
  transport: GitWorkflowTransport;
  gitStore: StoreApi<WorkspaceGitStoreState>;
  activeExecutionRoot: () => {
    workspaceId: string;
    worktreePath: string | null;
  } | null;
  getWorkspaceGen: () => number;
  getCallbacks: () => GitWorkflowCallbacks;
}

// Generates a unique client operation ID for controlled push cancellation before the RPC settles.
function createPushOperationId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `push-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

// Builds the push dialog and "Commit & Push" actions bound to `gitWorkflowStore`.
export function createPushWorkflowActions(deps: PushActionBuilderDeps) {
  const {
    set,
    get,
    transport,
    gitStore,
    activeExecutionRoot,
    getWorkspaceGen,
    getCallbacks,
  } = deps;

  let pushPreviewGen = 0;

  const previewPushRpc = transport.previewGitPush ?? defaultPreviewGitPush;
  const pushBranchRpc = transport.pushGitBranch ?? defaultPushGitBranch;
  const cancelPushRpc = transport.cancelGitPush ?? defaultCancelGitPush;

  // Loads a fresh push preview with workspace and request generation guards.
  async function fetchPushPreview(
    remoteOverride?: string | null,
  ): Promise<GitPushPreview | null> {
    const root = activeExecutionRoot();
    if (!root) {
      set({ pushPreviewLoading: false, pushPreview: null });
      return null;
    }

    const expectedWsGen = getWorkspaceGen();
    pushPreviewGen += 1;
    const expectedPreviewGen = pushPreviewGen;
    set({
      pushPreviewLoading: true,
      pushPreviewError: null,
      pushPreviewErrorId: null,
    });

    try {
      const preview = await previewPushRpc({
        workspaceId: root.workspaceId,
        worktreePath: root.worktreePath,
        remoteOverride: remoteOverride ?? null,
      });
      if (
        getWorkspaceGen() !== expectedWsGen ||
        pushPreviewGen !== expectedPreviewGen
      ) {
        return null;
      }
      set({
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
        getWorkspaceGen() !== expectedWsGen ||
        pushPreviewGen !== expectedPreviewGen
      ) {
        return null;
      }
      if (isWriteLeaseBusyError(error)) {
        gitStore.getState().markWriteLeaseBlocked(true);
      }
      const parts = formatCommandFailureParts(error);
      set({
        pushPreviewLoading: false,
        pushPreviewError: parts.message,
        pushPreviewErrorId: parts.errorId,
      });
      return null;
    }
  }

  // Fetches push preview after a local commit and either redirects default branches or returns a pushable preview.
  async function resolvePostCommitPreview(params: {
    root: { workspaceId: string; worktreePath: string | null };
    commitOid: string;
    shortOid: string;
    committedBranch: string | null;
    expectedWsGen: number;
    isRetry: boolean;
  }): Promise<
    | { outcome: "ready"; preview: GitPushPreview }
    | { outcome: "redirected_default" }
    | { outcome: "failed" }
  > {
    const {
      root,
      commitOid,
      shortOid,
      committedBranch,
      expectedWsGen,
      isRetry,
    } = params;

    let preview: GitPushPreview;
    try {
      preview = await previewPushRpc({
        workspaceId: root.workspaceId,
        worktreePath: root.worktreePath,
        remoteOverride: null,
      });
    } catch (error) {
      if (getWorkspaceGen() !== expectedWsGen) return { outcome: "failed" };
      if (isWriteLeaseBusyError(error)) {
        gitStore.getState().markWriteLeaseBlocked(true);
      }
      set({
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

    if (getWorkspaceGen() !== expectedWsGen) return { outcome: "failed" };

    // Never bypass default-branch protection: hand off directly to GitPushDialog for explicit confirmation.
    if (preview.available && preview.isDefaultBranch) {
      set({
        mutationPending: false,
        commitDialogOpen: false,
        commitPushPartial: null,
        ...EMPTY_PUSH_STATE,
        pushDialogOpen: true,
        pushPreview: preview,
        selectedRemote: preview.remoteName,
        confirmDefaultBranch: false,
      });
      if (!isRetry) {
        getCallbacks().onSuccessNotice?.("git.commitSuccess", { shortOid });
      }
      return { outcome: "redirected_default" };
    }

    if (!preview.available || !preview.localBranch || !preview.remoteName) {
      set({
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

  // Clears active push state and records a preserved partial-success commit+push failure.
  function recordCommitPushPartialFailure(params: {
    commitOid: string;
    shortOid: string;
    branchName: string | null;
    failure: GitPushFailureState;
  }) {
    set({
      mutationPending: false,
      pushing: false,
      cancellingPush: false,
      activePushOperationId: null,
      commitPushPartial: params,
    });
  }

  // Runs the controlled push after a local commit, preserving partial-success state if remote delivery fails.
  async function executePostCommitPush(params: {
    root: { workspaceId: string; worktreePath: string | null };
    commitOid: string;
    shortOid: string;
    committedBranch: string | null;
    expectedWsGen: number;
    isRetry: boolean;
  }): Promise<boolean> {
    const resolved = await resolvePostCommitPreview(params);
    if (resolved.outcome === "redirected_default") return true;
    if (resolved.outcome === "failed") return false;

    const {
      root,
      commitOid,
      shortOid,
      committedBranch,
      expectedWsGen,
      isRetry,
    } = params;
    const { preview } = resolved;
    const localBranch = preview.localBranch as string;
    const remoteName = preview.remoteName as string;
    const operationId = createPushOperationId();

    set({
      pushing: true,
      cancellingPush: false,
      activePushOperationId: operationId,
    });

    try {
      const pushResult = await pushBranchRpc({
        workspaceId: root.workspaceId,
        worktreePath: root.worktreePath,
        operationId,
        expectedBranch: localBranch,
        remoteName,
        setUpstream: preview.setUpstream,
        confirmDefaultBranch: false,
      });
      if (getWorkspaceGen() !== expectedWsGen) return false;

      await gitStore
        .getState()
        .refreshStatus({ silent: true, invalidateDiffs: false });
      if (getWorkspaceGen() !== expectedWsGen) return false;

      if (!pushResult.ok) {
        recordCommitPushPartialFailure({
          commitOid,
          shortOid,
          branchName: committedBranch ?? localBranch,
          failure: failureFromPushResult(pushResult),
        });
        return false;
      }

      set({
        mutationPending: false,
        pushing: false,
        cancellingPush: false,
        activePushOperationId: null,
        commitDialogOpen: false,
        commitPushPartial: null,
      });
      const callbacks = getCallbacks();
      callbacks.onMutationSettled?.();
      callbacks.onSuccessNotice?.(
        isRetry ? "git.pushSuccessNotice" : "git.commitAndPushSuccess",
        {
          shortOid,
          branch: pushResult.localBranch ?? localBranch,
          remote: pushResult.remoteName ?? remoteName,
        },
      );
      return true;
    } catch (error) {
      if (getWorkspaceGen() !== expectedWsGen) return false;
      if (isWriteLeaseBusyError(error)) {
        gitStore.getState().markWriteLeaseBlocked(true);
      }
      recordCommitPushPartialFailure({
        commitOid,
        shortOid,
        branchName: committedBranch ?? localBranch,
        failure: failureFromUnknownError(error),
      });
      return false;
    }
  }

  return {
    // Opens the host-mounted Push dialog and fetches a fresh pre-push verification preview.
    openPushDialog: async (options?: {
      remoteOverride?: string | null;
      preserveFailure?: GitPushFailureState | null;
    }) => {
      if (get().pushing) return;
      set({
        commitDialogOpen: false,
        createBranchOpen: false,
        commitPushPartial: null,
        ...EMPTY_PUSH_STATE,
        pushDialogOpen: true,
        selectedRemote: options?.remoteOverride ?? null,
        pushFailure: options?.preserveFailure ?? null,
      });
      await fetchPushPreview(options?.remoteOverride ?? null);
    },

    // Closes the Push dialog unless a controlled push operation is currently in flight.
    closePushDialog: () => {
      if (get().pushing) return;
      pushPreviewGen += 1;
      set({ ...EMPTY_PUSH_STATE });
    },

    // Refreshes the push verification preview for the selected or overridden remote.
    refreshPushPreview: async (remoteOverride?: string | null) => {
      if (get().pushing) return;
      const targetRemote =
        remoteOverride !== undefined ? remoteOverride : get().selectedRemote;
      await fetchPushPreview(targetRemote);
    },

    // Switches target remote in the Push dialog and refetches the preview immediately.
    selectPushRemote: async (remoteName: string) => {
      if (get().pushing) return;
      set({
        selectedRemote: remoteName,
        confirmDefaultBranch: false,
        pushResult: null,
        pushFailure: null,
      });
      await fetchPushPreview(remoteName);
    },

    // Updates the mandatory confirmation checkbox state when pushing to the default branch.
    setConfirmDefaultBranch: (confirmed: boolean) =>
      set({ confirmDefaultBranch: confirmed }),

    // Safely switches from the default-branch push warning directly to Create Branch.
    switchFromPushToCreateBranch: () => {
      if (get().pushing) return;
      pushPreviewGen += 1;
      set({
        ...EMPTY_PUSH_STATE,
        createBranchOpen: true,
        createBranchErrorKey: null,
        createBranchErrorDetail: null,
      });
    },

    // Executes a controlled non-force `pushGitBranch` operation with cancellation support and structured failure capture.
    submitPush: async () => {
      const root = activeExecutionRoot();
      if (!root) return false;

      const state = get();
      const guard = evaluatePushSubmitGuard({
        preview: state.pushPreview,
        confirmDefaultBranch: state.confirmDefaultBranch,
        writeLeaseBusy: gitStore.getState().isWriteLeaseBusy(),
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
      const expectedWsGen = getWorkspaceGen();

      set({
        pushing: true,
        cancellingPush: false,
        activePushOperationId: operationId,
        pushResult: null,
        pushFailure: null,
      });

      try {
        const result = await pushBranchRpc({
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
        if (getWorkspaceGen() !== expectedWsGen) return false;

        await gitStore
          .getState()
          .refreshStatus({ silent: true, invalidateDiffs: false });
        if (getWorkspaceGen() !== expectedWsGen) return false;

        if (!result.ok) {
          set({
            pushing: false,
            cancellingPush: false,
            activePushOperationId: null,
            pushResult: null,
            pushFailure: failureFromPushResult(result),
          });
          return false;
        }

        set({
          pushing: false,
          cancellingPush: false,
          activePushOperationId: null,
          pushResult: result,
          pushFailure: null,
        });
        const callbacks = getCallbacks();
        callbacks.onMutationSettled?.();
        callbacks.onSuccessNotice?.("git.pushSuccessNotice", {
          branch: result.localBranch ?? localBranch,
          remote: result.remoteName ?? targetRemote ?? "",
        });
        return true;
      } catch (error) {
        if (getWorkspaceGen() !== expectedWsGen) return false;
        if (isWriteLeaseBusyError(error)) {
          gitStore.getState().markWriteLeaseBlocked(true);
        }
        set({
          pushing: false,
          cancellingPush: false,
          activePushOperationId: null,
          pushResult: null,
          pushFailure: failureFromUnknownError(error),
        });
        return false;
      }
    },

    // Requests cancellation of the currently in-flight remote push via its active operationId.
    cancelActivePush: async () => {
      const state = get();
      if (
        !state.pushing ||
        !state.activePushOperationId ||
        state.cancellingPush
      ) {
        return false;
      }
      set({ cancellingPush: true });
      try {
        return await cancelPushRpc(state.activePushOperationId);
      } catch {
        set({ cancellingPush: false });
        return false;
      }
    },

    // Commits local changes and immediately pushes (or hands off to GitPushDialog on default branch).
    submitCommitAndPush: async () => {
      const root = activeExecutionRoot();
      if (!root) return false;

      const state = get();
      const gitState = gitStore.getState();
      const guard = evaluateCommitSubmitGuard({
        status: gitState.status,
        includeUnstaged: state.commitIncludeUnstaged,
        message: state.commitMessageDraft,
        writeLeaseBusy: gitState.isWriteLeaseBusy(),
        pending: state.mutationPending || state.pushing,
      });
      if (!guard.canSubmit) {
        const errorKey = commitBlockReasonToErrorKey(guard.blockReason);
        if (errorKey) {
          set({ commitErrorKey: errorKey, commitError: null });
        }
        return false;
      }
      if (!canCommitAndPush(gitState.status?.summary ?? null)) {
        return false;
      }

      const expectedWsGen = getWorkspaceGen();
      set({
        mutationPending: true,
        commitErrorKey: null,
        commitError: null,
        commitPushPartial: null,
      });

      let commitOid: string;
      let committedBranch: string | null;
      try {
        const commitResult = await transport.commitGitChanges({
          workspaceId: root.workspaceId,
          worktreePath: root.worktreePath,
          message: state.commitMessageDraft,
          includeUnstaged: state.commitIncludeUnstaged,
          paths: null,
        });
        if (getWorkspaceGen() !== expectedWsGen) return false;
        commitOid = commitResult.commitOid;
        committedBranch = commitResult.branch;
      } catch (error) {
        if (getWorkspaceGen() !== expectedWsGen) return false;
        const writeLeaseBlocked = isWriteLeaseBusyError(error);
        if (writeLeaseBlocked) {
          gitStore.getState().markWriteLeaseBlocked(true);
        }
        set({
          mutationPending: false,
          commitErrorKey: writeLeaseBlocked ? "git.errorWriteLeaseBusy" : null,
          commitError: extractErrorMessage(error),
        });
        return false;
      }

      set({
        commitMessageDraft: "",
        commitErrorKey: null,
        commitError: null,
        branchesResult: null,
      });
      await gitStore
        .getState()
        .refreshStatus({ silent: true, invalidateDiffs: true });
      if (getWorkspaceGen() !== expectedWsGen) return false;
      getCallbacks().onMutationSettled?.();

      return await executePostCommitPush({
        root,
        commitOid,
        shortOid: commitOid.slice(0, 7),
        committedBranch,
        expectedWsGen,
        isRetry: false,
      });
    },

    // Retries the remote push after a partial-success Commit & Push without creating a duplicate commit.
    retryCommitPush: async () => {
      const root = activeExecutionRoot();
      const partial = get().commitPushPartial;
      if (!root || !partial || get().mutationPending || get().pushing) {
        return false;
      }
      if (gitStore.getState().isWriteLeaseBusy()) {
        set({
          commitErrorKey: "git.errorWriteLeaseBusy",
          commitError: null,
        });
        return false;
      }
      const expectedWsGen = getWorkspaceGen();
      set({ mutationPending: true, commitErrorKey: null, commitError: null });
      return await executePostCommitPush({
        root,
        commitOid: partial.commitOid,
        shortOid: partial.shortOid,
        committedBranch: partial.branchName,
        expectedWsGen,
        isRetry: true,
      });
    },

    // Transitions from a partial-success Commit & Push banner into the full Push Review dialog.
    openPushDialogFromCommitPartial: async () => {
      const partial = get().commitPushPartial;
      if (get().pushing) return;
      await get().openPushDialog({
        preserveFailure: partial?.failure ?? null,
      });
    },
  };
}
