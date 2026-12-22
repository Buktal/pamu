/**
 * Switch-assist action builders and post-commit retry reconciliation for `gitWorkflowStore`.
 * Handles blocked -> commit -> auto-retry switch and post-commit `retry-switch` transitions cleanly
 * while reading live write-lease occupancy from the single-source write-lease store via `gitStore`.
 */

import type { GitBranchMutationResult } from "@pamu/contracts";
import type { StoreApi } from "zustand/vanilla";
import { isWriteLeaseBusyError } from "@/features/workspace/git/gitModel";
import type { WorkspaceGitStoreState } from "@/features/workspace/git/workspaceGitStoreHelpers";
import { extractErrorMessage } from "@/i18n";
import {
  buildSwitchAssistContext,
  evaluateCommitSubmitGuard,
  type GitSwitchAssistContext,
  isSwitchAssistOverwriteKind,
  resolveBranchMutationErrorKey,
} from "./gitWorkflowModel";
import {
  commitBlockReasonToErrorKey,
  EMPTY_SWITCH_ASSIST_STATE,
  type GitWorkflowCallbacks,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
} from "./gitWorkflowState";

export interface SwitchAssistSliceDeps {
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

// Refreshes switch-assist context metadata from the latest Git status after a post-commit switch failure.
function buildPostCommitRetryContext(params: {
  previous: GitSwitchAssistContext;
  result?: GitBranchMutationResult;
  gitStore: StoreApi<WorkspaceGitStoreState>;
}): {
  step: "blocked" | "retry-switch";
  context: GitSwitchAssistContext;
} {
  const latestStatus = params.gitStore.getState().status;
  if (params.result && isSwitchAssistOverwriteKind(params.result.kind)) {
    const fresh = buildSwitchAssistContext({
      targetBranch: params.previous.targetBranch,
      result: params.result,
      status: latestStatus,
    });
    if (fresh && fresh.totalCommitFileCount > 0) {
      return { step: "blocked", context: fresh };
    }
  }

  const summary = latestStatus?.summary ?? params.result?.summary;
  return {
    step: "retry-switch",
    context: {
      ...params.previous,
      currentBranch: summary?.currentBranch ?? params.previous.currentBranch,
      detachedHead: summary?.detachedHead ?? params.previous.detachedHead,
      headOid: summary?.headOid ?? params.previous.headOid,
      affectedFiles: [],
      totalCommitFileCount: 0,
      totalCommitAdditions: 0,
      totalCommitDeletions: 0,
      hasConflicts: (summary?.conflictedCount ?? 0) > 0,
      operationInProgress: summary?.operationInProgress ?? null,
    },
  };
}

// Executes a branch switch attempt during switch-assist (after commit or direct retry) and settles state.
async function executeSwitchAssistRetry(
  deps: SwitchAssistSliceDeps,
  root: { workspaceId: string; worktreePath: string | null },
  context: GitSwitchAssistContext,
  expectedWsGen: number,
): Promise<boolean> {
  const { set, transport, gitStore, getWorkspaceGen, getCallbacks } = deps;
  try {
    const retryResult = await transport.switchGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      branchName: context.targetBranch,
    });
    if (getWorkspaceGen() !== expectedWsGen) return false;

    if (!retryResult.ok) {
      if (retryResult.kind === "write_lease_busy") {
        gitStore.getState().markWriteLeaseBlocked(true);
      }
      const next = buildPostCommitRetryContext({
        previous: context,
        result: retryResult,
        gitStore,
      });
      set({
        mutationPending: false,
        branchesResult: null,
        switchAssistStep: next.step,
        switchAssistContext: next.context,
        switchAssistCommitDraft: "",
        switchAssistErrorKey: resolveBranchMutationErrorKey(retryResult.kind),
        switchAssistError: retryResult.detail ?? retryResult.message,
      });
      return false;
    }

    set({
      mutationPending: false,
      branchesResult: null,
      ...EMPTY_SWITCH_ASSIST_STATE,
    });
    await gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
    const callbacks = getCallbacks();
    callbacks.onMutationSettled?.();
    callbacks.onSuccessNotice?.("git.switchBranchSuccess", {
      branch: retryResult.branchName ?? context.targetBranch,
    });
    return true;
  } catch (error) {
    if (getWorkspaceGen() !== expectedWsGen) return false;
    const writeLeaseBlocked = isWriteLeaseBusyError(error);
    if (writeLeaseBlocked) {
      gitStore.getState().markWriteLeaseBlocked(true);
    }
    const next = buildPostCommitRetryContext({
      previous: context,
      gitStore,
    });
    set({
      mutationPending: false,
      branchesResult: null,
      switchAssistStep: next.step,
      switchAssistContext: next.context,
      switchAssistCommitDraft: "",
      switchAssistErrorKey: writeLeaseBlocked
        ? "git.errorWriteLeaseBusy"
        : null,
      switchAssistError: extractErrorMessage(error),
    });
    return false;
  }
}

// Commits current changes (`includeUnstaged: true`) and automatically retries switching to the target branch.
async function executeSwitchAssistCommit(
  deps: SwitchAssistSliceDeps,
): Promise<boolean> {
  const {
    set,
    get,
    transport,
    gitStore,
    activeExecutionRoot,
    getWorkspaceGen,
    getCallbacks,
  } = deps;
  const root = activeExecutionRoot();
  const state = get();
  const context = state.switchAssistContext;
  if (!root || !context) return false;

  const gitState = gitStore.getState();
  const guard = evaluateCommitSubmitGuard({
    status: gitState.status,
    includeUnstaged: true,
    message: state.switchAssistCommitDraft,
    writeLeaseBusy: gitState.isWriteLeaseBusy(),
    pending: state.mutationPending,
  });
  if (!guard.canSubmit) {
    const errorKey = commitBlockReasonToErrorKey(guard.blockReason);
    if (errorKey) {
      set({ switchAssistErrorKey: errorKey, switchAssistError: null });
    }
    return false;
  }

  const expectedWsGen = getWorkspaceGen();
  set({
    mutationPending: true,
    switchAssistErrorKey: null,
    switchAssistError: null,
  });

  try {
    await transport.commitGitChanges({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      message: state.switchAssistCommitDraft,
      includeUnstaged: true,
      paths: null,
    });
    if (getWorkspaceGen() !== expectedWsGen) return false;
  } catch (error) {
    if (getWorkspaceGen() !== expectedWsGen) return false;
    const writeLeaseBlocked = isWriteLeaseBusyError(error);
    if (writeLeaseBlocked) {
      gitStore.getState().markWriteLeaseBlocked(true);
    }
    // Preserve typed commit draft on commit failure so the user can fix hook/lock issues without retyping.
    set({
      mutationPending: false,
      switchAssistErrorKey: writeLeaseBlocked
        ? "git.errorWriteLeaseBusy"
        : null,
      switchAssistError: extractErrorMessage(error),
    });
    return false;
  }

  // Commit succeeded: immediately clear draft and refresh status before retrying the branch switch.
  set({ switchAssistCommitDraft: "", branchesResult: null });
  await gitStore
    .getState()
    .refreshStatus({ silent: true, invalidateDiffs: true });
  if (getWorkspaceGen() !== expectedWsGen) return false;
  getCallbacks().onMutationSettled?.();

  return executeSwitchAssistRetry(deps, root, context, expectedWsGen);
}

// Directly retries switching to the target branch after a switch-assist commit already succeeded.
async function executeDirectSwitchAssistRetry(
  deps: SwitchAssistSliceDeps,
): Promise<boolean> {
  const { set, get, gitStore, activeExecutionRoot, getWorkspaceGen } = deps;
  const root = activeExecutionRoot();
  const state = get();
  const context = state.switchAssistContext;
  if (!root || !context || state.mutationPending) return false;

  if (gitStore.getState().isWriteLeaseBusy()) {
    set({
      switchAssistErrorKey: "git.errorWriteLeaseBusy",
      switchAssistError: null,
    });
    return false;
  }

  const expectedWsGen = getWorkspaceGen();
  set({
    mutationPending: true,
    switchAssistErrorKey: null,
    switchAssistError: null,
  });

  return executeSwitchAssistRetry(deps, root, context, expectedWsGen);
}

// Builds the switch-assist state transitions and async commit/retry actions bound to `gitWorkflowStore`.
export function createSwitchAssistActions(deps: SwitchAssistSliceDeps) {
  const { set } = deps;

  return {
    // Advances the switch-assist dialog from Step 1 (blocked overview) to Step 2 (manual commit + retry).
    proceedSwitchAssistToCommit: () =>
      set((state) =>
        state.switchAssistContext
          ? {
              switchAssistStep: "commit",
              switchAssistErrorKey: null,
              switchAssistError: null,
            }
          : state,
      ),

    // Returns the switch-assist dialog from Step 2 back to Step 1 while keeping the typed draft intact.
    backSwitchAssistToBlocked: () =>
      set((state) =>
        state.switchAssistContext
          ? {
              switchAssistStep: "blocked",
              switchAssistErrorKey: null,
              switchAssistError: null,
            }
          : state,
      ),

    // Dismisses the switch-assist flow cleanly and resets its transient draft and errors.
    closeSwitchAssistDialog: () => set({ ...EMPTY_SWITCH_ASSIST_STATE }),

    // Updates the switch-assist Step 2 commit message draft while clearing inline errors.
    setSwitchAssistCommitMessage: (message: string) =>
      set({
        switchAssistCommitDraft: message,
        switchAssistErrorKey: null,
        switchAssistError: null,
      }),

    // Commits current changes (`includeUnstaged: true`) and automatically retries switching to the target branch.
    submitSwitchAssistCommit: () => executeSwitchAssistCommit(deps),

    // Directly retries switching to the target branch after a switch-assist commit already succeeded.
    retrySwitchAssistBranch: () => executeDirectSwitchAssistRetry(deps),
  };
}
