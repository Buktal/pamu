/**
 * Create/Open PR dialog, status popover, pre-flight preparation, and submission actions for `pullRequestStore`.
 */
import type {
  CreatePullRequestResult,
  PullRequestSnapshot,
} from "@pamu/contracts";
import type { StoreApi } from "zustand/vanilla";
import { formatCommandFailureParts } from "@/i18n";
import { evaluatePullRequestCreateGuard } from "./pullRequestModel";
import {
  buildStatusFromSnapshot,
  EMPTY_DIALOG_STATE,
  type ExecutionRootPullRequestSlice,
  type PullRequestStoreState,
  type PullRequestStoreTransport,
} from "./pullRequestStoreState";

export interface PullRequestDialogActionDeps {
  set: StoreApi<PullRequestStoreState>["setState"];
  get: StoreApi<PullRequestStoreState>["getState"];
  transport: PullRequestStoreTransport;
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
  deps: PullRequestDialogActionDeps,
  options: { preserveForm: boolean },
): Promise<void> {
  const state = deps.get();
  if (!state.activeWorkspaceId || !state.activeRootKey) {
    deps.set({
      preparing: false,
      prepareResult: null,
      prepareError: null,
      prepareErrorId: null,
    });
    return;
  }

  const expectedRootGen = deps.gens.activeRoot;
  const expectedDialogGen = deps.gens.dialogSession;
  deps.gens.prepare += 1;
  const expectedPrepareGen = deps.gens.prepare;
  const rootKey = state.activeRootKey;

  deps.set({
    preparing: true,
    prepareError: null,
    prepareErrorId: null,
  });

  try {
    const result = await deps.transport.preparePullRequest({
      workspaceId: state.activeWorkspaceId,
      worktreePath: state.activeWorktreePath,
      threadId: state.activeThreadId,
    });
    if (
      deps.gens.activeRoot !== expectedRootGen ||
      deps.gens.dialogSession !== expectedDialogGen ||
      deps.gens.prepare !== expectedPrepareGen
    ) {
      return;
    }

    const current = deps.get();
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

    deps.set({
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
      deps.patchRootSlice(rootKey, (prev) => ({
        ...prev,
        branchName: existingPr.headBranch,
        status: buildStatusFromSnapshot(prev.status, existingPr),
        lastFetchedAt: deps.clock(),
        error: null,
      }));
      deps.notifyActivePr?.(existingPr);
      void deps.get().loadLinkedThreads(existingPr);
      if (state.activeThreadId) {
        void deps.get().loadThreadPullRequests(state.activeThreadId, {
          silent: true,
        });
      }
    }
  } catch (error) {
    if (
      deps.gens.activeRoot !== expectedRootGen ||
      deps.gens.dialogSession !== expectedDialogGen ||
      deps.gens.prepare !== expectedPrepareGen
    ) {
      return;
    }
    const parts = formatCommandFailureParts(error);
    deps.set({
      preparing: false,
      prepareError: parts.message,
      prepareErrorId: parts.errorId,
    });
  }
}

// Creates a pull request (or reuses an existing open PR), updates root cache, and loads linked threads.
async function executeSubmitCreatePullRequest(
  deps: PullRequestDialogActionDeps,
): Promise<boolean> {
  const state = deps.get();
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

  const expectedRootGen = deps.gens.activeRoot;
  const expectedDialogGen = deps.gens.dialogSession;
  deps.set({
    creating: true,
    createError: null,
    createErrorCode: null,
    createErrorId: null,
  });

  try {
    const result = await deps.transport.createPullRequest({
      workspaceId,
      worktreePath: state.activeWorktreePath,
      threadId: state.activeThreadId,
      baseBranch: state.baseBranch.trim(),
      title: state.title.trim(),
      body: state.body,
      draft: state.draft,
    });
    if (
      deps.gens.activeRoot !== expectedRootGen ||
      deps.gens.dialogSession !== expectedDialogGen
    ) {
      return false;
    }

    const pr = result.pullRequest;
    deps.patchRootSlice(rootKey, (prev) => ({
      ...prev,
      branchName: pr.headBranch,
      status: buildStatusFromSnapshot(prev.status, pr),
      loading: false,
      refreshing: false,
      error: null,
      lastFetchedAt: deps.clock(),
    }));

    deps.set({
      creating: false,
      createResult: result,
      createError: null,
      createErrorCode: null,
      createErrorId: null,
    });
    deps.notifyActivePr?.(pr);
    deps.getOnPullRequestCreated()?.(result);
    await deps.get().loadLinkedThreads(pr);
    if (state.activeThreadId) {
      void deps.get().loadThreadPullRequests(state.activeThreadId, {
        silent: true,
      });
    }
    return true;
  } catch (error) {
    if (
      deps.gens.activeRoot !== expectedRootGen ||
      deps.gens.dialogSession !== expectedDialogGen
    ) {
      return false;
    }
    const parts = formatCommandFailureParts(error);
    deps.set({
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
  deps: PullRequestDialogActionDeps,
) {
  return {
    // Opens the Create/Open PR dialog and runs pre-flight readiness & existing-PR detection.
    openCreatePullRequestDialog: async () => {
      deps.gens.dialogSession += 1;
      deps.set({
        ...EMPTY_DIALOG_STATE,
        statusPopoverOpen: false,
        dialogOpen: true,
      });
      await runPreparePullRequest(deps, { preserveForm: false });
    },

    // Re-runs pre-flight checks inside the open PR dialog while preserving any user-typed draft fields.
    recheckPreparePullRequest: async () => {
      if (!deps.get().dialogOpen || deps.get().creating) return;
      deps.set({
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      });
      await runPreparePullRequest(deps, { preserveForm: true });
    },

    // Closes the PR dialog unless a creation request is actively in flight.
    closePullRequestDialog: () => {
      if (deps.get().creating) return;
      deps.gens.dialogSession += 1;
      deps.gens.prepare += 1;
      deps.set({ ...EMPTY_DIALOG_STATE });
    },

    // Controls the Changes-pane PR status/checks popover visibility and triggers lazy refresh/linked threads on open.
    setStatusPopoverOpen: (open: boolean) => {
      deps.set({ statusPopoverOpen: open });
      if (open) {
        void deps.get().refreshBranchStatus({ forceRefresh: false });
        void deps.get().loadLinkedThreads();
      }
    },

    // Opens the PR status/checks popover (closing the create dialog if idle) and refreshes linked threads.
    openStatusPopover: () => {
      if (!deps.get().creating && deps.get().dialogOpen) {
        deps.gens.dialogSession += 1;
        deps.gens.prepare += 1;
        deps.set({ ...EMPTY_DIALOG_STATE, statusPopoverOpen: true });
      } else {
        deps.set({ statusPopoverOpen: true });
      }
      void deps.get().refreshBranchStatus({ forceRefresh: false });
      void deps.get().loadLinkedThreads();
    },

    // Updates the target base branch input and clears stale submission errors.
    setBaseBranch: (baseBranch: string) =>
      deps.set({
        baseBranch,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      }),

    // Updates the PR title input and clears stale submission errors.
    setTitle: (title: string) =>
      deps.set({
        title,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      }),

    // Updates the PR description textarea and clears stale submission errors.
    setBody: (body: string) =>
      deps.set({
        body,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      }),

    // Toggles Draft PR mode in the creation form.
    setDraft: (draft: boolean) => deps.set({ draft }),

    // Creates a pull request (or reuses an existing open PR), updates root cache, and loads linked threads.
    submitCreatePullRequest: () => executeSubmitCreatePullRequest(deps),
  };
}
