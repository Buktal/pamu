/**
 * Create/Open PR dialog, status popover, pre-flight preparation, and submission actions for `pullRequestStore`.
 */
import type {
  CreatePullRequestResult,
  PullRequestSnapshot,
} from "@pamu/contracts";
import type { StoreApi } from "zustand/vanilla";
import { createPullRequest, preparePullRequest } from "@/agent/client";
import { formatCommandFailureParts } from "@/i18n";
import { evaluatePullRequestCreateGuard } from "./pullRequestModel";
import {
  buildStatusFromSnapshot,
  EMPTY_DIALOG_STATE,
  type ExecutionRootPullRequestSlice,
  type PullRequestStoreState,
} from "./pullRequestStoreState";

export interface PullRequestDialogActionContext {
  set: StoreApi<PullRequestStoreState>["setState"];
  get: StoreApi<PullRequestStoreState>["getState"];
  clock: () => number;
  notifyActivePr?: (pr: PullRequestSnapshot | null) => void;
  getOnPullRequestCreated: () =>
    | ((result: CreatePullRequestResult) => void)
    | undefined;
  gens: {
    activeRoot: number;
    dialogSession: number;
    prepare: number;
  };
  patchRootSlice: (
    rootKey: string,
    updater: (
      prev: ExecutionRootPullRequestSlice,
    ) => ExecutionRootPullRequestSlice,
  ) => ExecutionRootPullRequestSlice;
}

// Loads pre-flight readiness for the active root and initializes create-form defaults.
async function runPreparePullRequest(
  ctx: PullRequestDialogActionContext,
  options: { preserveForm: boolean },
): Promise<void> {
  const state = ctx.get();
  if (!state.activeWorkspaceId || !state.activeRootKey) {
    ctx.set({
      preparing: false,
      prepareResult: null,
      prepareError: null,
      prepareErrorId: null,
    });
    return;
  }

  const expectedRootGen = ctx.gens.activeRoot;
  const expectedDialogGen = ctx.gens.dialogSession;
  ctx.gens.prepare += 1;
  const expectedPrepareGen = ctx.gens.prepare;
  const rootKey = state.activeRootKey;

  ctx.set({
    preparing: true,
    prepareError: null,
    prepareErrorId: null,
  });

  try {
    const result = await preparePullRequest({
      workspaceId: state.activeWorkspaceId,
      worktreePath: state.activeWorktreePath,
      threadId: state.activeThreadId,
    });
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen ||
      ctx.gens.prepare !== expectedPrepareGen
    ) {
      return;
    }

    const current = ctx.get();
    const nextBase =
      options.preserveForm && current.baseBranch.trim()
        ? current.baseBranch
        : (result.defaultBaseBranch ?? "");
    const nextTitle =
      options.preserveForm && current.title.trim()
        ? current.title
        : result.suggestedTitle;
    const nextBody =
      options.preserveForm && current.body.trim()
        ? current.body
        : result.suggestedBody;

    ctx.set({
      preparing: false,
      prepareResult: result,
      prepareError: null,
      prepareErrorId: null,
      baseBranch: nextBase,
      title: nextTitle,
      body: nextBody,
    });

    // If pre-flight discovered an open PR, immediately sync the root cache and composer pill.
    if (result.existingPullRequest) {
      const existingPr = result.existingPullRequest;
      ctx.patchRootSlice(rootKey, (prev) => ({
        ...prev,
        branchName: existingPr.headBranch,
        status: buildStatusFromSnapshot(prev.status, existingPr),
        lastFetchedAt: ctx.clock(),
        error: null,
      }));
      ctx.notifyActivePr?.(existingPr);
      void ctx.get().loadLinkedThreads(existingPr);
      if (state.activeThreadId) {
        void ctx.get().loadThreadPullRequests(state.activeThreadId, {
          silent: true,
        });
      }
    }
  } catch (error) {
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen ||
      ctx.gens.prepare !== expectedPrepareGen
    ) {
      return;
    }
    const parts = formatCommandFailureParts(error);
    ctx.set({
      preparing: false,
      prepareError: parts.message,
      prepareErrorId: parts.errorId,
    });
  }
}

// Creates a pull request (or reuses an existing open PR), updates root cache, and loads linked threads.
async function executeSubmitCreatePullRequest(
  ctx: PullRequestDialogActionContext,
): Promise<boolean> {
  const state = ctx.get();
  const rootKey = state.activeRootKey;
  const workspaceId = state.activeWorkspaceId;
  if (!rootKey || !workspaceId) return false;

  const guard = evaluatePullRequestCreateGuard({
    prepare: state.prepareResult,
    baseBranch: state.baseBranch,
    title: state.title,
    preparing: state.preparing,
    creating: state.creating,
  });
  if (!guard.canSubmit) return false;

  const expectedRootGen = ctx.gens.activeRoot;
  const expectedDialogGen = ctx.gens.dialogSession;
  ctx.set({
    creating: true,
    createError: null,
    createErrorCode: null,
    createErrorId: null,
  });

  try {
    const result = await createPullRequest({
      workspaceId,
      worktreePath: state.activeWorktreePath,
      threadId: state.activeThreadId,
      baseBranch: state.baseBranch.trim(),
      title: state.title.trim(),
      body: state.body,
      draft: state.draft,
    });
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen
    ) {
      return false;
    }

    const pr = result.pullRequest;
    ctx.patchRootSlice(rootKey, (prev) => ({
      ...prev,
      branchName: pr.headBranch,
      status: buildStatusFromSnapshot(prev.status, pr),
      loading: false,
      refreshing: false,
      error: null,
      lastFetchedAt: ctx.clock(),
    }));

    ctx.set({
      creating: false,
      createResult: result,
      createError: null,
      createErrorCode: null,
      createErrorId: null,
    });
    ctx.notifyActivePr?.(pr);
    ctx.getOnPullRequestCreated()?.(result);
    await ctx.get().loadLinkedThreads(pr);
    if (state.activeThreadId) {
      void ctx.get().loadThreadPullRequests(state.activeThreadId, {
        silent: true,
      });
    }
    return true;
  } catch (error) {
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen
    ) {
      return false;
    }
    const parts = formatCommandFailureParts(error);
    ctx.set({
      creating: false,
      createError: parts.message,
      createErrorCode: parts.code,
      createErrorId: parts.errorId,
    });
    return false;
  }
}

// Builds PR dialog lifecycle, popover toggle, form field, and creation submission actions.
export function createPullRequestDialogActions(
  ctx: PullRequestDialogActionContext,
) {
  return {
    // Opens the Create/Open PR dialog and runs pre-flight readiness & existing-PR detection.
    openCreatePullRequestDialog: async () => {
      ctx.gens.dialogSession += 1;
      ctx.set({
        ...EMPTY_DIALOG_STATE,
        statusPopoverOpen: false,
        dialogOpen: true,
      });
      await runPreparePullRequest(ctx, { preserveForm: false });
    },

    // Re-runs pre-flight checks inside the open PR dialog while preserving any user-typed draft fields.
    recheckPreparePullRequest: async () => {
      if (!ctx.get().dialogOpen || ctx.get().creating) return;
      ctx.set({
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      });
      await runPreparePullRequest(ctx, { preserveForm: true });
    },

    // Closes the PR dialog unless a creation request is actively in flight.
    closePullRequestDialog: () => {
      if (ctx.get().creating) return;
      ctx.gens.dialogSession += 1;
      ctx.gens.prepare += 1;
      ctx.set({ ...EMPTY_DIALOG_STATE });
    },

    // Controls the Changes-pane PR status/checks popover visibility and triggers lazy refresh/linked threads on open.
    setStatusPopoverOpen: (open: boolean) => {
      ctx.set({ statusPopoverOpen: open });
      if (open) {
        void ctx.get().refreshBranchStatus({ forceRefresh: false });
        void ctx.get().loadLinkedThreads();
      }
    },

    // Opens the PR status/checks popover (closing the create dialog if idle) and refreshes linked threads.
    openStatusPopover: () => {
      if (!ctx.get().creating && ctx.get().dialogOpen) {
        ctx.gens.dialogSession += 1;
        ctx.gens.prepare += 1;
        ctx.set({ ...EMPTY_DIALOG_STATE, statusPopoverOpen: true });
      } else {
        ctx.set({ statusPopoverOpen: true });
      }
      void ctx.get().refreshBranchStatus({ forceRefresh: false });
      void ctx.get().loadLinkedThreads();
    },

    // Updates the target base branch input and clears stale submission errors.
    setBaseBranch: (baseBranch: string) =>
      ctx.set({
        baseBranch,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      }),

    // Updates the PR title input and clears stale submission errors.
    setTitle: (title: string) =>
      ctx.set({
        title,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      }),

    // Updates the PR description textarea and clears stale submission errors.
    setBody: (body: string) =>
      ctx.set({
        body,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      }),

    // Toggles Draft PR mode in the creation form.
    setDraft: (draft: boolean) => ctx.set({ draft }),

    // Creates a pull request (or reuses an existing open PR), updates root cache, and loads linked threads.
    submitCreatePullRequest: () => executeSubmitCreatePullRequest(ctx),
  };
}
