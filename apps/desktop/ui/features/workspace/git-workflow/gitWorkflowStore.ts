/**
 * Shared Zustand store orchestrating local Git branch listing & switching,
 * branch creation, 2-step overwrite switch-assist (delegated to `gitWorkflowSwitchAssist`),
 * and the local Commit dialog with mixed-scope toggles and draft preservation on failure.
 * Reads write-lease occupancy solely from the single-source write-lease store via `gitStore`.
 */
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  cancelGitPush,
  commitGitChanges,
  createGitBranch,
  listGitBranches,
  previewGitPush,
  pushGitBranch,
  switchGitBranch,
} from "@/agent/client";
import { isWriteLeaseBusyError } from "@/features/workspace/git/gitModel";
import {
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "@/features/workspace/git/workspaceGitStore";
import { extractErrorMessage } from "@/i18n";
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import { useDialogStore } from "@/state";
import {
  buildSwitchAssistContext,
  evaluateCommitSubmitGuard,
  isSwitchAssistOverwriteKind,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
} from "./gitWorkflowModel";
import { createPushWorkflowActions } from "./gitWorkflowPush";
import {
  commitBlockReasonToErrorKey,
  EMPTY_PUSH_STATE,
  EMPTY_SWITCH_ASSIST_STATE,
  type GitWorkflowCallbacks,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
  INITIAL_GIT_WORKFLOW_STATE,
} from "./gitWorkflowState";
import { createSwitchAssistActions } from "./gitWorkflowSwitchAssist";

export type {
  GitWorkflowCallbacks,
  GitWorkflowStoreState,
  GitWorkflowTransport,
  SwitchAssistStep,
} from "./gitWorkflowState";

const defaultTransport: GitWorkflowTransport = {
  listGitBranches,
  switchGitBranch,
  createGitBranch,
  commitGitChanges,
  previewGitPush,
  pushGitBranch,
  cancelGitPush,
};

interface WorkflowRuntimeContext {
  set: StoreApi<GitWorkflowStoreState>["setState"];
  get: StoreApi<GitWorkflowStoreState>["getState"];
  transport: GitWorkflowTransport;
  gitStore: StoreApi<WorkspaceGitStoreState>;
  activeExecutionRoot: () => {
    workspaceId: string;
    worktreePath: string | null;
  } | null;
  gens: {
    workspace: number;
    branchRequest: number;
  };
  getCallbacks: () => GitWorkflowCallbacks;
}

// Syncs execution-root binding and invalidates stale cached branch snapshots whenever external Git state changes.
function executeSyncWorkspaceGitSnapshot(
  ctx: WorkflowRuntimeContext,
  params: Parameters<GitWorkflowStoreState["syncWorkspaceGitSnapshot"]>[0],
): void {
  const { workspaceId, worktreePath, rootKey, revision, currentBranch } =
    params;
  const current = ctx.get();
  const normalizedWorktree = normalizeWorktreePath(worktreePath);
  const resolvedRootKey =
    rootKey !== undefined
      ? rootKey
      : workspaceId
        ? buildExecutionRootKey(workspaceId, normalizedWorktree)
        : null;
  if (current.rootKey !== resolvedRootKey) {
    ctx.gens.workspace += 1;
    ctx.gens.branchRequest += 1;
    ctx.set({
      ...INITIAL_GIT_WORKFLOW_STATE,
      workspaceId,
      worktreePath: normalizedWorktree,
      rootKey: resolvedRootKey,
      syncedRevision: revision,
      syncedBranch: currentBranch,
    });
    return;
  }

  const branchChanged = current.syncedBranch !== currentBranch;
  const branchOrRevisionChanged =
    current.syncedRevision !== revision || branchChanged;
  if (branchOrRevisionChanged) {
    // Drop stale local branch list snapshots (and stale branch PR badge on branch switch) after external Git updates.
    ctx.set({
      syncedRevision: revision,
      syncedBranch: currentBranch,
      branchesResult: null,
      ...(branchChanged ? { activeBranchPullRequest: null } : {}),
    });
  }
}

// Fetches local branches for the active execution root with generation guards against stale responses.
async function executeLoadBranches(
  ctx: WorkflowRuntimeContext,
  options?: { force?: boolean },
): Promise<void> {
  const root = ctx.activeExecutionRoot();
  if (!root) {
    ctx.set({
      branchesResult: null,
      loadingBranches: false,
      branchesError: null,
    });
    return;
  }
  if (!options?.force && ctx.get().branchesResult && !ctx.get().branchesError) {
    return;
  }

  const expectedWsGen = ctx.gens.workspace;
  ctx.gens.branchRequest += 1;
  const expectedBranchGen = ctx.gens.branchRequest;
  ctx.set({ loadingBranches: true, branchesError: null });

  try {
    const result = await ctx.transport.listGitBranches(
      root.workspaceId,
      root.worktreePath,
    );
    if (
      ctx.gens.workspace !== expectedWsGen ||
      ctx.gens.branchRequest !== expectedBranchGen
    ) {
      return;
    }
    ctx.set({
      branchesResult: result,
      loadingBranches: false,
      branchesError: null,
    });
  } catch (error) {
    if (
      ctx.gens.workspace !== expectedWsGen ||
      ctx.gens.branchRequest !== expectedBranchGen
    ) {
      return;
    }
    ctx.set({
      loadingBranches: false,
      branchesError: extractErrorMessage(error),
    });
  }
}

// Switches HEAD to an existing local branch in the active execution root, launching switch-assist on overwrite blocks.
async function executeRequestSwitchBranch(
  ctx: WorkflowRuntimeContext,
  branchName: string,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  const trimmedTarget = branchName.trim();
  if (
    !root ||
    !trimmedTarget ||
    ctx.get().mutationPending ||
    ctx.get().pushing
  ) {
    return false;
  }

  if (ctx.gitStore.getState().isWriteLeaseBusy()) {
    ctx.getCallbacks().onErrorFeedback?.("git.errorWriteLeaseBusy", null);
    return false;
  }

  const expectedWsGen = ctx.gens.workspace;
  ctx.set({ mutationPending: true });

  try {
    const result = await ctx.transport.switchGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      branchName: trimmedTarget,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    if (!result.ok) {
      ctx.set({ mutationPending: false });
      if (result.kind === "write_lease_busy") {
        ctx.gitStore.getState().markWriteLeaseBlocked(true);
      }
      if (isSwitchAssistOverwriteKind(result.kind)) {
        // Refresh Git status before opening switch-assist so working-tree edits invisible to `.git` watching are reflected.
        const refreshedStatus = await ctx.gitStore
          .getState()
          .refreshStatus({ silent: true, invalidateDiffs: true });
        if (ctx.gens.workspace !== expectedWsGen) return false;
        const latestStatus = refreshedStatus ?? ctx.gitStore.getState().status;
        const context = buildSwitchAssistContext({
          targetBranch: trimmedTarget,
          result,
          status: latestStatus,
        });
        if (context) {
          ctx.set({
            commitDialogOpen: false,
            switchAssistContext: context,
            switchAssistStep: "blocked",
            switchAssistCommitDraft: "",
            switchAssistErrorKey: null,
            switchAssistError: null,
          });
          return false;
        }
      }
      const errorKey = resolveBranchMutationErrorKey(result.kind);
      ctx
        .getCallbacks()
        .onErrorFeedback?.(errorKey, result.detail ?? result.message, {
          branch: result.branchName ?? trimmedTarget,
        });
      return false;
    }

    ctx.set({
      mutationPending: false,
      branchesResult: null,
      ...EMPTY_SWITCH_ASSIST_STATE,
    });

    if (result.didChange || result.created) {
      await ctx.gitStore
        .getState()
        .refreshStatus({ silent: true, invalidateDiffs: true });
      const callbacks = ctx.getCallbacks();
      callbacks.onMutationSettled?.();
      callbacks.onSuccessNotice?.("git.switchBranchSuccess", {
        branch: result.branchName ?? trimmedTarget,
      });
    }
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    const writeLeaseBlocked = isWriteLeaseBusyError(error);
    if (writeLeaseBlocked) {
      ctx.gitStore.getState().markWriteLeaseBlocked(true);
    }
    ctx.set({ mutationPending: false });
    const errorKey = writeLeaseBlocked ? "git.errorWriteLeaseBusy" : null;
    ctx.getCallbacks().onErrorFeedback?.(errorKey, extractErrorMessage(error), {
      branch: trimmedTarget,
    });
    return false;
  }
}

// Validates and creates a new local branch in the active execution root, switching HEAD on success.
async function executeSubmitCreateBranch(
  ctx: WorkflowRuntimeContext,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  const trimmedName = ctx.get().createBranchName.trim();
  if (!root || ctx.get().mutationPending || ctx.get().pushing) return false;
  if (!trimmedName) {
    ctx.set({
      createBranchErrorKey: "git.errorInvalidBranchName",
      createBranchErrorDetail: null,
    });
    return false;
  }

  if (ctx.gitStore.getState().isWriteLeaseBusy()) {
    ctx.set({
      createBranchErrorKey: "git.errorWriteLeaseBusy",
      createBranchErrorDetail: null,
    });
    return false;
  }

  const expectedWsGen = ctx.gens.workspace;
  ctx.set({
    mutationPending: true,
    createBranchErrorKey: null,
    createBranchErrorDetail: null,
  });

  try {
    const result = await ctx.transport.createGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      branchName: trimmedName,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    if (!result.ok) {
      if (result.kind === "write_lease_busy") {
        ctx.gitStore.getState().markWriteLeaseBlocked(true);
      }
      ctx.set({
        mutationPending: false,
        createBranchErrorKey: resolveBranchMutationErrorKey(result.kind),
        createBranchErrorDetail: result.detail ?? result.message,
      });
      return false;
    }

    ctx.set({
      mutationPending: false,
      createBranchOpen: false,
      createBranchName: "",
      createBranchErrorKey: null,
      createBranchErrorDetail: null,
      branchesResult: null,
    });
    await ctx.gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
    const callbacks = ctx.getCallbacks();
    callbacks.onMutationSettled?.();
    callbacks.onSuccessNotice?.("git.createBranchSuccess", {
      branch: result.branchName ?? trimmedName,
    });
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    const writeLeaseBlocked = isWriteLeaseBusyError(error);
    if (writeLeaseBlocked) {
      ctx.gitStore.getState().markWriteLeaseBlocked(true);
    }
    ctx.set({
      mutationPending: false,
      createBranchErrorKey: writeLeaseBlocked
        ? "git.errorWriteLeaseBusy"
        : "git.errorBranchMutationGeneric",
      createBranchErrorDetail: extractErrorMessage(error),
    });
    return false;
  }
}

// Submits a local Git commit in the active execution root, preserving the draft on failure.
async function executeSubmitCommit(
  ctx: WorkflowRuntimeContext,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  if (!root) return false;

  const state = ctx.get();
  const gitState = ctx.gitStore.getState();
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
      ctx.set({ commitErrorKey: errorKey, commitError: null });
    }
    return false;
  }

  const expectedWsGen = ctx.gens.workspace;
  ctx.set({
    mutationPending: true,
    commitErrorKey: null,
    commitError: null,
  });

  try {
    const result = await ctx.transport.commitGitChanges({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      message: state.commitMessageDraft,
      includeUnstaged: state.commitIncludeUnstaged,
      paths: null,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    // Clear draft only after commit succeeds so failed attempts preserve user input.
    ctx.set({
      mutationPending: false,
      commitDialogOpen: false,
      commitMessageDraft: "",
      commitErrorKey: null,
      commitError: null,
      branchesResult: null,
    });
    await ctx.gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
    const callbacks = ctx.getCallbacks();
    callbacks.onMutationSettled?.();
    callbacks.onSuccessNotice?.("git.commitSuccess", {
      shortOid: result.commitOid.slice(0, 7),
    });
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    const writeLeaseBlocked = isWriteLeaseBusyError(error);
    if (writeLeaseBlocked) {
      ctx.gitStore.getState().markWriteLeaseBlocked(true);
    }
    // Preserve commitMessageDraft intact so the user can adjust and retry without retyping.
    ctx.set({
      mutationPending: false,
      commitErrorKey: writeLeaseBlocked ? "git.errorWriteLeaseBusy" : null,
      commitError: extractErrorMessage(error),
    });
    return false;
  }
}

// Builds Create Branch and Commit dialog open/close/draft setter actions.
function createWorkflowDialogControlActions(ctx: WorkflowRuntimeContext) {
  return {
    // Opens the host-mounted Create Branch dialog (closing any open Commit or idle Push dialog while preserving commit draft).
    openCreateBranchDialog: () =>
      ctx.set((state) => ({
        commitDialogOpen: false,
        ...(state.pushing ? {} : EMPTY_PUSH_STATE),
        createBranchOpen: true,
        createBranchErrorKey: null,
        createBranchErrorDetail: null,
      })),

    // Closes the Create Branch dialog and clears its transient input and error state.
    closeCreateBranchDialog: () =>
      ctx.set({
        createBranchOpen: false,
        createBranchName: "",
        createBranchErrorKey: null,
        createBranchErrorDetail: null,
      }),

    // Updates the Create Branch input value and clears inline validation feedback.
    setCreateBranchName: (name: string) =>
      ctx.set({
        createBranchName: name,
        createBranchErrorKey: null,
        createBranchErrorDetail: null,
      }),

    // Opens the local Commit Dialog with smart default `includeUnstaged` initialization.
    openCommitDialog: () => {
      const status = ctx.gitStore.getState().status;
      ctx.set((state) => ({
        ...(state.pushing ? {} : EMPTY_PUSH_STATE),
        commitDialogOpen: true,
        commitIncludeUnstaged: resolveDefaultIncludeUnstaged(status),
        commitErrorKey: null,
        commitError: null,
        commitPushPartial: null,
      }));
    },

    // Closes the local Commit Dialog (blocked while pushing), preserving or clearing the draft as requested.
    closeCommitDialog: (options?: { clearDraft?: boolean }) =>
      ctx.set((state) => {
        if (state.pushing || state.mutationPending) return state;
        return {
          commitDialogOpen: false,
          commitErrorKey: null,
          commitError: null,
          commitPushPartial: null,
          commitMessageDraft: options?.clearDraft
            ? ""
            : state.commitMessageDraft,
        };
      }),

    // Updates the multiline commit message draft and clears prior submission errors.
    setCommitMessage: (message: string) =>
      ctx.set({
        commitMessageDraft: message,
        commitErrorKey: null,
        commitError: null,
      }),

    // Toggles whether unstaged working-tree edits are included in the pending commit.
    setCommitIncludeUnstaged: (includeUnstaged: boolean) =>
      ctx.set({
        commitIncludeUnstaged: includeUnstaged,
        commitErrorKey: null,
        commitError: null,
      }),
  };
}

// Creates an isolated Git workflow store coordinating branch operations, switch-assist recovery, and local commits.
export function createGitWorkflowStore(
  transport: GitWorkflowTransport = defaultTransport,
  gitStore: StoreApi<WorkspaceGitStoreState> = workspaceGitStore,
  initialCallbacks: GitWorkflowCallbacks = {},
) {
  let callbacks: GitWorkflowCallbacks = { ...initialCallbacks };
  const gens = { workspace: 0, branchRequest: 0 };

  return createStore<GitWorkflowStoreState>((set, get) => {
    // Resolves the currently active execution root from the workflow or backing Git status store.
    function activeExecutionRoot(): {
      workspaceId: string;
      worktreePath: string | null;
    } | null {
      const state = get();
      const gitState = gitStore.getState();
      const workspaceId = state.workspaceId ?? gitState.workspaceId;
      if (!workspaceId) return null;
      const worktreePath =
        state.workspaceId !== null ? state.worktreePath : gitState.worktreePath;
      return { workspaceId, worktreePath };
    }

    const ctx: WorkflowRuntimeContext = {
      set,
      get,
      transport,
      gitStore,
      activeExecutionRoot,
      gens,
      getCallbacks: () => callbacks,
    };

    const sharedSliceDeps = {
      set,
      get,
      transport,
      gitStore,
      activeExecutionRoot,
      getWorkspaceGen: () => gens.workspace,
      getCallbacks: () => callbacks,
    };

    return {
      ...INITIAL_GIT_WORKFLOW_STATE,
      ...createSwitchAssistActions(sharedSliceDeps),
      ...createPushWorkflowActions(sharedSliceDeps),
      ...createWorkflowDialogControlActions(ctx),

      // Attaches host-level feedback and query-invalidation callbacks without recreating the store.
      setCallbacks: (nextCallbacks) => {
        callbacks = { ...nextCallbacks };
      },

      // Syncs the active branch's pull-request snapshot so composer pill and push dialog reflect PR state.
      setActiveBranchPullRequest: (activeBranchPullRequest) => {
        set({ activeBranchPullRequest });
      },

      syncWorkspaceGitSnapshot: (params) =>
        executeSyncWorkspaceGitSnapshot(ctx, params),
      loadBranches: (options) => executeLoadBranches(ctx, options),
      requestSwitchBranch: (branchName) =>
        executeRequestSwitchBranch(ctx, branchName),
      submitCreateBranch: () => executeSubmitCreateBranch(ctx),
      submitCommit: () => executeSubmitCommit(ctx),

      // Resets all Git workflow state cleanly (used in test isolation).
      reset: () => {
        gens.workspace += 1;
        gens.branchRequest += 1;
        callbacks = {};
        set({ ...INITIAL_GIT_WORKFLOW_STATE });
      },
    };
  });
}

/** Singleton Git workflow store shared across TitleBar, Composer Changes Pill, Changes Pane, and GitWorkflowHost. */
export const gitWorkflowStore = createGitWorkflowStore();

gitWorkflowStore.subscribe((git) => {
  const open =
    git.createBranchOpen ||
    git.commitDialogOpen ||
    git.pushDialogOpen ||
    (git.switchAssistStep !== null && git.switchAssistContext !== null);
  useDialogStore.getState().setModalScope("git-workflow-dialogs", open);
});

// React selector hook bound to the shared singleton `gitWorkflowStore`.
export function useGitWorkflowStore<T>(
  selector: (state: GitWorkflowStoreState) => T,
): T {
  return useStore(gitWorkflowStore, selector);
}
