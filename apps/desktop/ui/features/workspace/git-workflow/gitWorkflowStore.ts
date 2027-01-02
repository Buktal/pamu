/**
 * Shared Zustand store orchestrating local Git branch listing & switching,
 * branch creation, 2-step overwrite switch-assist (delegated to `gitWorkflowSwitchAssist`),
 * and the local Commit dialog with mixed-scope toggles and draft preservation on failure.
 */
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  cancelTextGeneration,
  commitGitChanges,
  createGitBranch,
  deleteGitBranch,
  generateCommitMessage,
  listGitBranches,
  switchGitBranch,
} from "@/agent/client";
import { isCommandFailure } from "@/agent/errors";
import { resolveActiveGenerationProviderContext } from "@/features/workspace/delivery/generationProviderContext";
import {
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "@/features/workspace/git/workspaceGitStore";
import i18n, { extractErrorMessage } from "@/i18n";
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import {
  buildSwitchAssistContext,
  evaluateCommitAmendEligibility,
  evaluateCommitSubmitGuard,
  isCompletableGitOperation,
  isSwitchAssistOverwriteKind,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
} from "./gitWorkflowModel";
import { createPushWorkflowActions } from "./gitWorkflowPush";
import {
  commitBlockReasonToErrorKey,
  EMPTY_PUSH_STATE,
  EMPTY_SWITCH_ASSIST_STATE,
  type GitWorkflowStoreState,
  INITIAL_GIT_WORKFLOW_STATE,
  invalidateGitWorkflowQueries,
  notifyGitWorkflowError,
  notifyGitWorkflowSuccess,
} from "./gitWorkflowState";
import { createSwitchAssistActions } from "./gitWorkflowSwitchAssist";

export type {
  GitWorkflowStoreState,
  SwitchAssistStep,
} from "./gitWorkflowState";

interface WorkflowRuntimeContext {
  set: StoreApi<GitWorkflowStoreState>["setState"];
  get: StoreApi<GitWorkflowStoreState>["getState"];
  gitStore: StoreApi<WorkspaceGitStoreState>;
  activeExecutionRoot: () => {
    workspaceId: string;
    worktreePath: string | null;
  } | null;
  gens: {
    workspace: number;
    branchRequest: number;
  };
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
    cancelActiveCommitGeneration(ctx);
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
  if (branchChanged) {
    cancelActiveCommitGeneration(ctx);
  }
  const branchOrRevisionChanged =
    current.syncedRevision !== revision || branchChanged;
  if (branchOrRevisionChanged) {
    // Drop stale local branch list snapshots and default-branch confirmation after branch or external Git updates.
    ctx.set({
      syncedRevision: revision,
      syncedBranch: currentBranch,
      branchesResult: null,
      ...(branchChanged
        ? {
            commitConfirmDefaultBranch: false,
            commitGeneratingMessage: false,
            commitGenerationRequestId: null,
          }
        : {}),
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
    const result = await listGitBranches(root.workspaceId, root.worktreePath);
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

  const expectedWsGen = ctx.gens.workspace;
  ctx.set({ mutationPending: true });

  try {
    const result = await switchGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      branchName: trimmedTarget,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    if (!result.ok) {
      ctx.set({ mutationPending: false });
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
      notifyGitWorkflowError(errorKey, result.detail ?? result.message, {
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
      invalidateGitWorkflowQueries();
      notifyGitWorkflowSuccess("git.switchBranchSuccess", {
        branch: result.branchName ?? trimmedTarget,
      });
    }
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    ctx.set({ mutationPending: false });
    notifyGitWorkflowError(null, extractErrorMessage(error), {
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

  const expectedWsGen = ctx.gens.workspace;
  ctx.set({
    mutationPending: true,
    createBranchErrorKey: null,
    createBranchErrorDetail: null,
  });

  try {
    const result = await createGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      branchName: trimmedName,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    if (!result.ok) {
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
    invalidateGitWorkflowQueries();
    notifyGitWorkflowSuccess("git.createBranchSuccess", {
      branch: result.branchName ?? trimmedName,
    });
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    ctx.set({
      mutationPending: false,
      createBranchErrorKey: "git.errorBranchMutationGeneric",
      createBranchErrorDetail: extractErrorMessage(error),
    });
    return false;
  }
}

// Deletes a local branch in the active execution root, escalating to explicit force confirmation if unmerged.
async function executeSubmitDeleteBranch(
  ctx: WorkflowRuntimeContext,
  force = false,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  const branchName = ctx.get().deleteBranchTarget?.trim() ?? "";
  if (!root || !branchName || ctx.get().mutationPending || ctx.get().pushing) {
    return false;
  }

  const expectedWsGen = ctx.gens.workspace;
  ctx.set({
    mutationPending: true,
    deleteBranchErrorKey: null,
    deleteBranchErrorDetail: null,
  });

  try {
    const result = await deleteGitBranch({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      branchName,
      force,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    if (!result.ok) {
      const needsForce = result.kind === "branch_not_merged" && !force;
      ctx.set({
        mutationPending: false,
        deleteBranchForceRequired:
          needsForce || ctx.get().deleteBranchForceRequired,
        deleteBranchErrorKey: resolveBranchMutationErrorKey(result.kind),
        deleteBranchErrorDetail: result.detail ?? result.message,
      });
      return false;
    }

    ctx.set({
      mutationPending: false,
      deleteBranchTarget: null,
      deleteBranchForceRequired: false,
      deleteBranchErrorKey: null,
      deleteBranchErrorDetail: null,
      branchesResult: null,
    });
    await ctx.gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
    invalidateGitWorkflowQueries();
    notifyGitWorkflowSuccess("git.deleteBranchSuccess", {
      branch: result.branchName ?? branchName,
    });
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    ctx.set({
      mutationPending: false,
      deleteBranchErrorKey: "git.errorBranchMutationGeneric",
      deleteBranchErrorDetail: extractErrorMessage(error),
    });
    return false;
  }
}

// Cancels any active commit-message generation request on the host without throwing.
function cancelActiveCommitGeneration(ctx: WorkflowRuntimeContext): void {
  const reqId = ctx.get().commitGenerationRequestId;
  if (!reqId) return;
  ctx.set({
    commitGeneratingMessage: false,
    commitGenerationRequestId: null,
  });
  void cancelTextGeneration(reqId).catch(() => {});
}

// Runs stateless AI commit message generation for the current commit scope, preserving user draft on failure.
async function executeGenerateCommitMessage(
  ctx: WorkflowRuntimeContext,
): Promise<boolean> {
  const root = ctx.activeExecutionRoot();
  const state = ctx.get();
  if (
    !root ||
    state.mutationPending ||
    state.pushing ||
    state.commitGeneratingMessage
  ) {
    return false;
  }
  const requestId = crypto.randomUUID();
  const expectedWsGen = ctx.gens.workspace;
  const providerCtx = resolveActiveGenerationProviderContext();
  ctx.set({
    commitGeneratingMessage: true,
    commitGenerationRequestId: requestId,
    commitGenerationError: null,
  });
  try {
    const result = await generateCommitMessage({
      requestId,
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      includeUnstaged: state.commitIncludeUnstaged,
      amend: state.commitAmend,
      instanceId: providerCtx.instanceId,
      modelId: providerCtx.modelId,
      reasoningEffort: providerCtx.reasoningEffort,
    });
    if (
      ctx.gens.workspace !== expectedWsGen ||
      ctx.get().commitGenerationRequestId !== requestId
    ) {
      return false;
    }
    ctx.set({
      commitGeneratingMessage: false,
      commitGenerationRequestId: null,
      commitGenerationError: null,
      commitMessageDraft: result.message,
      commitErrorKey: null,
      commitError: null,
    });
    return true;
  } catch (error) {
    if (
      ctx.gens.workspace !== expectedWsGen ||
      ctx.get().commitGenerationRequestId !== requestId
    ) {
      return false;
    }
    const cancelled =
      isCommandFailure(error) && error.code === "text_generation_cancelled";
    ctx.set({
      commitGeneratingMessage: false,
      commitGenerationRequestId: null,
      commitGenerationError: cancelled
        ? null
        : extractErrorMessage(error) ||
          String(i18n.t("git.commitGenerateMessageFailed")),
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

  const expectedWsGen = ctx.gens.workspace;
  const isAmend = state.commitAmend;
  ctx.set({
    mutationPending: true,
    commitErrorKey: null,
    commitError: null,
  });

  try {
    const result = await commitGitChanges({
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      message: state.commitMessageDraft,
      includeUnstaged: state.commitIncludeUnstaged,
      paths: null,
      amend: isAmend,
    });
    if (ctx.gens.workspace !== expectedWsGen) return false;

    // Clear draft only after commit succeeds so failed attempts preserve user input.
    ctx.set({
      mutationPending: false,
      commitDialogOpen: false,
      commitAmend: false,
      commitMessageDraft: "",
      commitErrorKey: null,
      commitError: null,
      branchesResult: null,
    });
    await ctx.gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
    invalidateGitWorkflowQueries();
    notifyGitWorkflowSuccess(
      isAmend ? "git.commitAmendSuccess" : "git.commitSuccess",
      {
        shortOid: result.commitOid.slice(0, 7),
      },
    );
    return true;
  } catch (error) {
    if (ctx.gens.workspace !== expectedWsGen) return false;
    // Preserve commitMessageDraft intact so the user can adjust and retry without retyping.
    ctx.set({
      mutationPending: false,
      commitErrorKey: null,
      commitError: extractErrorMessage(error),
    });
    return false;
  }
}

// Builds Create Branch and Delete Branch dialog open/close/input actions.
function createBranchDialogControlActions(ctx: WorkflowRuntimeContext) {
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

    // Opens the host-mounted Delete Branch confirmation dialog for a non-current local branch.
    openDeleteBranchDialog: (branchName: string) =>
      ctx.set({
        deleteBranchTarget: branchName.trim(),
        deleteBranchForceRequired: false,
        deleteBranchErrorKey: null,
        deleteBranchErrorDetail: null,
      }),

    // Closes the Delete Branch confirmation dialog and clears transient error/force state.
    closeDeleteBranchDialog: () =>
      ctx.set((state) => {
        if (state.mutationPending) return state;
        return {
          deleteBranchTarget: null,
          deleteBranchForceRequired: false,
          deleteBranchErrorKey: null,
          deleteBranchErrorDetail: null,
        };
      }),
  };
}

// Builds Create/Delete Branch and Commit dialog open/close/draft setter actions.
function createWorkflowDialogControlActions(ctx: WorkflowRuntimeContext) {
  return {
    ...createBranchDialogControlActions(ctx),

    // Opens the local Commit Dialog with smart default `includeUnstaged`, amend auto-detection on clean trees, and message prefill.
    openCommitDialog: () => {
      const status = ctx.gitStore.getState().status;
      const prepared = status?.summary.preparedCommitMessage?.trim() ?? "";
      const headMsg = status?.summary.headCommitMessage?.trim() ?? "";
      const totalChanges =
        (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0);
      const completableOp = isCompletableGitOperation(
        status?.summary.operationInProgress ?? null,
      );
      const amendEligibility = evaluateCommitAmendEligibility(
        status?.summary ?? null,
      );
      const defaultAmend =
        totalChanges === 0 && !completableOp && amendEligibility.canAmend;
      ctx.set((state) => ({
        ...(state.pushing ? {} : EMPTY_PUSH_STATE),
        commitDialogOpen: true,
        commitAmend: defaultAmend,
        commitIncludeUnstaged: resolveDefaultIncludeUnstaged(status),
        commitConfirmDefaultBranch: false,
        commitMessageDraft:
          state.commitMessageDraft.trim().length === 0
            ? defaultAmend && headMsg.length > 0
              ? headMsg
              : prepared.length > 0
                ? prepared
                : state.commitMessageDraft
            : state.commitMessageDraft,
        commitErrorKey: null,
        commitError: null,
        commitPushPartial: null,
      }));
    },

    // Closes the local Commit Dialog (blocked while pushing), preserving or clearing the draft as requested.
    closeCommitDialog: (options?: { clearDraft?: boolean }) => {
      cancelActiveCommitGeneration(ctx);
      ctx.set((state) => {
        if (state.pushing || state.mutationPending) return state;
        return {
          commitDialogOpen: false,
          commitAmend: false,
          commitConfirmDefaultBranch: false,
          commitGeneratingMessage: false,
          commitGenerationRequestId: null,
          commitGenerationError: null,
          commitErrorKey: null,
          commitError: null,
          commitPushPartial: null,
          commitMessageDraft: options?.clearDraft
            ? ""
            : state.commitMessageDraft,
        };
      });
    },

    // Updates the multiline commit message draft, immediately cancelling any in-flight AI generation.
    setCommitMessage: (message: string) => {
      if (
        ctx.get().commitGenerationRequestId ||
        ctx.get().commitGeneratingMessage
      ) {
        cancelActiveCommitGeneration(ctx);
      }
      ctx.set({
        commitMessageDraft: message,
        commitGeneratingMessage: false,
        commitGenerationRequestId: null,
        commitGenerationError: null,
        commitErrorKey: null,
        commitError: null,
      });
    },

    // Toggles amend mode, cancelling any stale AI draft generation and prefilling HEAD when empty.
    setCommitAmend: (amend: boolean) => {
      cancelActiveCommitGeneration(ctx);
      const headMsg =
        ctx.gitStore.getState().status?.summary.headCommitMessage?.trim() ?? "";
      ctx.set((state) => ({
        commitAmend: amend,
        commitMessageDraft:
          amend && state.commitMessageDraft.trim().length === 0 && headMsg
            ? headMsg
            : state.commitMessageDraft,
        commitGeneratingMessage: false,
        commitGenerationRequestId: null,
        commitGenerationError: null,
        commitErrorKey: null,
        commitError: null,
      }));
    },

    // Toggles whether unstaged working-tree edits are included in the pending commit, cancelling stale generation.
    setCommitIncludeUnstaged: (includeUnstaged: boolean) => {
      cancelActiveCommitGeneration(ctx);
      ctx.set({
        commitIncludeUnstaged: includeUnstaged,
        commitGeneratingMessage: false,
        commitGenerationRequestId: null,
        commitGenerationError: null,
        commitErrorKey: null,
        commitError: null,
      });
    },

    // Updates inline default-branch push confirmation inside the Commit dialog.
    setCommitConfirmDefaultBranch: (confirmed: boolean) =>
      ctx.set({
        commitConfirmDefaultBranch: confirmed,
        commitErrorKey: null,
        commitError: null,
      }),
  };
}

// Creates an isolated Git workflow store coordinating branch operations, switch-assist recovery, and local commits.
export function createGitWorkflowStore(
  gitStore: StoreApi<WorkspaceGitStoreState> = workspaceGitStore,
) {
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
      gitStore,
      activeExecutionRoot,
      gens,
    };

    const sharedSliceContext = {
      set,
      get,
      gitStore,
      activeExecutionRoot,
      getWorkspaceGen: () => gens.workspace,
    };

    return {
      ...INITIAL_GIT_WORKFLOW_STATE,
      ...createSwitchAssistActions(sharedSliceContext),
      ...createPushWorkflowActions(sharedSliceContext),
      ...createWorkflowDialogControlActions(ctx),

      syncWorkspaceGitSnapshot: (params) =>
        executeSyncWorkspaceGitSnapshot(ctx, params),
      loadBranches: (options) => executeLoadBranches(ctx, options),
      requestSwitchBranch: (branchName) =>
        executeRequestSwitchBranch(ctx, branchName),
      submitCreateBranch: () => executeSubmitCreateBranch(ctx),
      submitDeleteBranch: (force) => executeSubmitDeleteBranch(ctx, force),
      generateCommitMessage: () => executeGenerateCommitMessage(ctx),
      cancelCommitMessageGeneration: async () => {
        cancelActiveCommitGeneration(ctx);
      },
      submitCommit: () => executeSubmitCommit(ctx),

      // Resets all Git workflow state cleanly (used in test isolation).
      reset: () => {
        cancelActiveCommitGeneration(ctx);
        gens.workspace += 1;
        gens.branchRequest += 1;
        set({ ...INITIAL_GIT_WORKFLOW_STATE });
      },
    };
  });
}

/** Singleton Git workflow store shared across TitleBar, Composer Changes Pill, Changes Pane, ExecutionRootDeliveryHost, and shellLifecycleCoordinator. */
export const gitWorkflowStore = createGitWorkflowStore();

// React selector hook bound to the shared singleton `gitWorkflowStore`.
export function useGitWorkflowStore<T>(
  selector: (state: GitWorkflowStoreState) => T,
): T {
  return useStore(gitWorkflowStore, selector);
}
