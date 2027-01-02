/**
 * Create/Open PR dialog, status popover, pre-flight preparation, and submission actions for `pullRequestStore`.
 */
import type { StoreApi } from "zustand/vanilla";
import {
  cancelGitPush,
  cancelTextGeneration,
  createPullRequest,
  generatePullRequestDraft,
  preparePullRequest,
  previewGitPush,
  pushGitBranch,
} from "@/agent/client";
import { isCommandFailure } from "@/agent/errors";
import { resolveActiveGenerationProviderContext } from "@/features/workspace/delivery/generationProviderContext";
import i18n, { extractErrorMessage, formatCommandFailureParts } from "@/i18n";
import { createClientId } from "@/lib/utils";
import { appToast } from "@/state";
import {
  evaluatePullRequestCreateGuard,
  evaluatePullRequestPushAndCreateGuard,
  resolvePullRequestForgeKind,
} from "./pullRequestModel";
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
  gens: {
    activeRoot: number;
    dialogSession: number;
    prepare: number;
    pushCancel: number;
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
  options: {
    preserveForm: boolean;
    preserveEmptyBody?: boolean;
    resetBaseBranch?: boolean;
  },
): Promise<boolean> {
  const state = ctx.get();
  if (!state.activeWorkspaceId || !state.activeRootKey) {
    ctx.set({
      preparing: false,
      prepareResult: null,
      prepareError: null,
      prepareErrorId: null,
    });
    return false;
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
      targetRemote: state.selectedTargetRemote,
    });
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen ||
      ctx.gens.prepare !== expectedPrepareGen
    ) {
      return false;
    }

    const current = ctx.get();
    const nextBase = options.resetBaseBranch
      ? (result.defaultBaseBranch ?? current.baseBranch)
      : options.preserveForm && current.baseBranch.trim()
        ? current.baseBranch
        : (result.defaultBaseBranch ?? "");
    const nextTitle =
      options.preserveForm && current.title.trim()
        ? current.title
        : result.suggestedTitle;
    const nextBody =
      options.preserveForm && (options.preserveEmptyBody || current.body.trim())
        ? current.body
        : result.suggestedBody;

    ctx.set({
      preparing: false,
      prepareResult: result,
      prepareError: null,
      prepareErrorId: null,
      selectedTargetRemote:
        result.targetRemoteName ?? current.selectedTargetRemote,
      baseBranch: nextBase,
      title: nextTitle,
      body: nextBody,
    });

    // If pre-flight discovered an open PR, immediately sync the root cache and composer pill.
    if (result.existingPullRequest) {
      const existingPr = result.existingPullRequest;
      ctx.patchRootSlice(rootKey, (prev) => ({
        ...prev,
        branchName: current.activeBranch ?? existingPr.headBranch,
        status: buildStatusFromSnapshot(prev.status, existingPr),
        lastFetchedAt: ctx.clock(),
        error: null,
      }));
      void ctx.get().loadLinkedThreads(existingPr);
      if (state.activeThreadId) {
        void ctx.get().loadThreadPullRequests(state.activeThreadId, {
          silent: true,
        });
      }
    }
    return true;
  } catch (error) {
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen ||
      ctx.gens.prepare !== expectedPrepareGen
    ) {
      return false;
    }
    const parts = formatCommandFailureParts(error);
    ctx.set({
      preparing: false,
      prepareError: parts.message,
      prepareErrorId: parts.errorId,
    });
    return false;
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
    pushingBeforeCreate: state.pushingBeforeCreate,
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
      targetRemote:
        state.selectedTargetRemote ??
        state.prepareResult?.targetRemoteName ??
        null,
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
      branchName: ctx.get().activeBranch ?? pr.headBranch,
      status: buildStatusFromSnapshot(prev.status, pr),
      loading: false,
      refreshing: false,
      error: null,
      lastFetchedAt: ctx.clock(),
    }));

    ctx.set({
      creating: false,
      createResult: result,
      preservedDraft: null,
      createError: null,
      createErrorCode: null,
      createErrorId: null,
    });
    const isGitLab = resolvePullRequestForgeKind(pr) === "gitlab";
    const noticeKey =
      result.outcome === "opened_existing"
        ? isGitLab
          ? "pullRequests.openExistingMrNotice"
          : "pullRequests.openExistingNotice"
        : isGitLab
          ? "pullRequests.createSuccessMrNotice"
          : "pullRequests.createSuccessNotice";
    appToast.success(String(i18n.t(noticeKey, { number: pr.number })));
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

// Executes the inline push step before PR creation and returns whether branch push succeeded.
async function runInlinePushBeforePr(
  ctx: PullRequestDialogActionContext,
  operationId: string,
  isAborted: () => boolean,
): Promise<boolean> {
  const state = ctx.get();
  const workspaceId = state.activeWorkspaceId;
  const prepare = state.prepareResult;
  if (!workspaceId || !prepare) return false;

  ctx.set({
    pushingBeforeCreate: true,
    pushOperationId: operationId,
    pushError: null,
    createError: null,
    createErrorCode: null,
    createErrorId: null,
  });

  try {
    const preview = await previewGitPush({
      workspaceId,
      worktreePath: state.activeWorktreePath,
      remoteOverride: prepare.pushRemoteName,
    });
    if (isAborted()) return false;
    if (!preview.available || !preview.localBranch || !preview.remoteName) {
      ctx.set({
        pushingBeforeCreate: false,
        pushOperationId: null,
        pushError:
          preview.message ??
          String(i18n.t("pullRequests.pushBeforeCreateFailed")),
      });
      return false;
    }
    if (preview.isDefaultBranch && !state.confirmDefaultBranchPush) {
      ctx.set({
        pushingBeforeCreate: false,
        pushOperationId: null,
        requiresDefaultBranchPushConfirm: true,
        pushError: String(
          i18n.t("pullRequests.defaultBranchPushConfirmRequired"),
        ),
      });
      return false;
    }

    const pushResult = await pushGitBranch({
      workspaceId,
      worktreePath: state.activeWorktreePath,
      operationId,
      expectedBranch: preview.localBranch,
      remoteName: preview.remoteName,
      setUpstream: preview.setUpstream,
      confirmDefaultBranch: preview.isDefaultBranch
        ? state.confirmDefaultBranchPush
        : false,
    });
    if (isAborted()) return false;
    if (!pushResult.ok) {
      const isCancelled = pushResult.failureKind === "cancelled";
      ctx.set({
        pushingBeforeCreate: false,
        pushOperationId: null,
        pushError: isCancelled
          ? null
          : (pushResult.message ??
            pushResult.outputExcerpt ??
            String(i18n.t("pullRequests.pushBeforeCreateFailed"))),
      });
      return false;
    }
    return true;
  } catch (error) {
    if (isAborted()) return false;
    const parts = formatCommandFailureParts(error);
    ctx.set({
      pushingBeforeCreate: false,
      pushOperationId: null,
      pushError:
        parts.message ?? String(i18n.t("pullRequests.pushBeforeCreateFailed")),
    });
    return false;
  }
}

// Pushes the unpushed head branch inline and immediately creates the PR while preserving user draft fields.
async function executePushAndCreatePullRequest(
  ctx: PullRequestDialogActionContext,
): Promise<boolean> {
  const state = ctx.get();
  const prepare = state.prepareResult;
  if (
    !state.activeWorkspaceId ||
    !prepare ||
    !evaluatePullRequestPushAndCreateGuard({
      prepare,
      baseBranch: state.baseBranch,
      title: state.title,
      preparing: state.preparing,
      creating: state.creating,
      pushingBeforeCreate: state.pushingBeforeCreate,
    })
  ) {
    return false;
  }

  const expectedRootGen = ctx.gens.activeRoot;
  const expectedDialogGen = ctx.gens.dialogSession;
  const expectedPushCancelGen = ctx.gens.pushCancel;
  const operationId = createClientId("pr-push");
  const isAborted = () =>
    ctx.gens.activeRoot !== expectedRootGen ||
    ctx.gens.dialogSession !== expectedDialogGen ||
    ctx.gens.pushCancel !== expectedPushCancelGen;

  const pushed = await runInlinePushBeforePr(ctx, operationId, isAborted);
  if (!pushed || isAborted()) return false;

  const prepared = await runPreparePullRequest(ctx, { preserveForm: true });
  if (isAborted()) return false;
  ctx.set({
    pushingBeforeCreate: false,
    pushOperationId: null,
    pushError: null,
    confirmDefaultBranchPush: false,
    requiresDefaultBranchPushConfirm: false,
  });
  if (!prepared) return false;
  if (ctx.get().prepareResult?.existingPullRequest) return true;
  return await executeSubmitCreatePullRequest(ctx);
}

// Cancels any active PR draft AI generation request without throwing.
function cancelActivePrDraftGeneration(
  ctx: PullRequestDialogActionContext,
): void {
  const reqId = ctx.get().generationRequestId;
  if (!reqId) return;
  ctx.set({ generatingDraft: false, generationRequestId: null });
  void cancelTextGeneration(reqId).catch(() => {});
}

// Runs stateless AI PR title & body generation from branch commits/diffs, preserving draft on failure.
async function executeGeneratePullRequestDraft(
  ctx: PullRequestDialogActionContext,
): Promise<boolean> {
  const state = ctx.get();
  const baseBranch = state.baseBranch.trim();
  if (
    !state.activeWorkspaceId ||
    !baseBranch ||
    state.preparing ||
    state.creating ||
    state.pushingBeforeCreate ||
    state.generatingDraft
  ) {
    return false;
  }
  const requestId = crypto.randomUUID();
  const expectedRootGen = ctx.gens.activeRoot;
  const expectedDialogGen = ctx.gens.dialogSession;
  const providerCtx = resolveActiveGenerationProviderContext();
  ctx.set({
    generatingDraft: true,
    generationRequestId: requestId,
    generationError: null,
  });
  try {
    const result = await generatePullRequestDraft({
      requestId,
      workspaceId: state.activeWorkspaceId,
      worktreePath: state.activeWorktreePath,
      baseBranch,
      targetRemote:
        state.selectedTargetRemote ??
        state.prepareResult?.targetRemoteName ??
        null,
      instanceId: providerCtx.instanceId,
      modelId: providerCtx.modelId,
      reasoningEffort: providerCtx.reasoningEffort,
      locale: i18n.language,
    });
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen ||
      ctx.get().generationRequestId !== requestId
    ) {
      return false;
    }
    ctx.set({
      generatingDraft: false,
      generationRequestId: null,
      generationError: null,
      title: result.title,
      body: result.body,
      createError: null,
      createErrorCode: null,
      createErrorId: null,
    });
    return true;
  } catch (error) {
    if (
      ctx.gens.activeRoot !== expectedRootGen ||
      ctx.gens.dialogSession !== expectedDialogGen ||
      ctx.get().generationRequestId !== requestId
    ) {
      return false;
    }
    const cancelled =
      isCommandFailure(error) && error.code === "text_generation_cancelled";
    ctx.set({
      generatingDraft: false,
      generationRequestId: null,
      generationError: cancelled
        ? null
        : extractErrorMessage(error) ||
          String(i18n.t("pullRequests.generateDraftFailed")),
    });
    return false;
  }
}

// Builds PR form-field setter and AI draft generation/cancellation actions.
function createPullRequestFormActions(ctx: PullRequestDialogActionContext) {
  return {
    // Updates the target base branch input, cancelling any in-flight AI draft generation for the old base.
    setBaseBranch: (baseBranch: string) => {
      cancelActivePrDraftGeneration(ctx);
      ctx.set({
        baseBranch,
        generatingDraft: false,
        generationRequestId: null,
        generationError: null,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      });
    },

    // Updates the PR title input, immediately cancelling any in-flight AI draft generation.
    setTitle: (title: string) => {
      if (ctx.get().generationRequestId || ctx.get().generatingDraft) {
        cancelActivePrDraftGeneration(ctx);
      }
      ctx.set({
        title,
        generatingDraft: false,
        generationRequestId: null,
        generationError: null,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      });
    },

    // Updates the PR description textarea, immediately cancelling any in-flight AI draft generation.
    setBody: (body: string) => {
      if (ctx.get().generationRequestId || ctx.get().generatingDraft) {
        cancelActivePrDraftGeneration(ctx);
      }
      ctx.set({
        body,
        generatingDraft: false,
        generationRequestId: null,
        generationError: null,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
      });
    },

    // Toggles Draft PR mode in the creation form.
    setDraft: (draft: boolean) => ctx.set({ draft }),

    // Generates PR title and body using stateless AI text generation over branch commits and diffs.
    generatePullRequestDraft: () => executeGeneratePullRequestDraft(ctx),

    // Cancels any active PR title and body AI generation request.
    cancelPullRequestDraftGeneration: async () => {
      cancelActivePrDraftGeneration(ctx);
    },
  };
}

// Opens the Create/Open PR dialog (restoring any preserved draft for the active root/branch) and prepares it.
async function executeOpenCreatePullRequestDialog(
  ctx: PullRequestDialogActionContext,
): Promise<void> {
  const state = ctx.get();
  const saved = state.preservedDraft;
  const matchesSaved =
    saved !== null &&
    saved.rootKey === state.activeRootKey &&
    saved.branchName === state.activeBranch;
  ctx.gens.dialogSession += 1;
  ctx.set({
    ...EMPTY_DIALOG_STATE,
    statusPopoverOpen: false,
    dialogOpen: true,
    preservedDraft: null,
    ...(matchesSaved
      ? {
          selectedTargetRemote: saved.selectedTargetRemote,
          baseBranch: saved.baseBranch,
          title: saved.title,
          body: saved.body,
          draft: saved.draft,
        }
      : {}),
  });
  await runPreparePullRequest(ctx, {
    preserveForm: matchesSaved,
    preserveEmptyBody: matchesSaved,
  });
}

// Closes the PR dialog unless submitting/pushing, optionally preserving the authored draft for push handoff.
function executeClosePullRequestDialog(
  ctx: PullRequestDialogActionContext,
  options?: { preserveDraft?: boolean },
): void {
  const state = ctx.get();
  if (state.creating || state.pushingBeforeCreate) return;
  cancelActivePrDraftGeneration(ctx);
  ctx.gens.dialogSession += 1;
  ctx.gens.prepare += 1;
  const shouldPreserve =
    Boolean(options?.preserveDraft) &&
    state.activeRootKey !== null &&
    state.createResult === null &&
    state.prepareResult?.existingPullRequest === null;
  ctx.set({
    ...EMPTY_DIALOG_STATE,
    preservedDraft: shouldPreserve
      ? {
          rootKey: state.activeRootKey as string,
          branchName: state.activeBranch,
          selectedTargetRemote: state.selectedTargetRemote,
          baseBranch: state.baseBranch,
          title: state.title,
          body: state.body,
          draft: state.draft,
        }
      : null,
  });
}

// Requests cancellation of the active inline push started by "Push & Create PR".
async function executeCancelPushBeforeCreate(
  ctx: PullRequestDialogActionContext,
): Promise<void> {
  const opId = ctx.get().pushOperationId;
  if (!opId) return;
  ctx.gens.pushCancel += 1;
  ctx.gens.prepare += 1;
  ctx.set({
    pushingBeforeCreate: false,
    pushOperationId: null,
    preparing: false,
  });
  try {
    await cancelGitPush(opId);
  } catch {
    // Ignore late cancel errors after the remote command has already settled.
  }
}

// Builds PR dialog lifecycle, popover toggle, form field, and creation submission actions.
export function createPullRequestDialogActions(
  ctx: PullRequestDialogActionContext,
) {
  return {
    openCreatePullRequestDialog: () => executeOpenCreatePullRequestDialog(ctx),

    // Re-runs pre-flight checks inside the open PR dialog while preserving any user-typed draft fields.
    recheckPreparePullRequest: async () => {
      if (
        !ctx.get().dialogOpen ||
        ctx.get().creating ||
        ctx.get().pushingBeforeCreate
      ) {
        return;
      }
      ctx.set({
        createError: null,
        createErrorCode: null,
        createErrorId: null,
        pushError: null,
      });
      await runPreparePullRequest(ctx, { preserveForm: true });
    },

    // Switches target remote repository and re-prepares while preserving draft title, body, and draft flag.
    setTargetRemote: async (remoteName: string) => {
      if (
        !ctx.get().dialogOpen ||
        ctx.get().creating ||
        ctx.get().pushingBeforeCreate
      ) {
        return;
      }
      cancelActivePrDraftGeneration(ctx);
      ctx.set({
        selectedTargetRemote: remoteName,
        generatingDraft: false,
        generationRequestId: null,
        generationError: null,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
        pushError: null,
        confirmDefaultBranchPush: false,
        requiresDefaultBranchPushConfirm: false,
      });
      await runPreparePullRequest(ctx, {
        preserveForm: true,
        resetBaseBranch: true,
      });
    },

    // Updates inline default-branch confirmation for Push & Create PR.
    setConfirmDefaultBranchPush: (confirmed: boolean) =>
      ctx.set({
        confirmDefaultBranchPush: confirmed,
        pushError: null,
      }),

    closePullRequestDialog: (options?: { preserveDraft?: boolean }) =>
      executeClosePullRequestDialog(ctx, options),

    // Controls the Changes-pane PR status/checks popover visibility and triggers lazy refresh/linked threads on open.
    setStatusPopoverOpen: (open: boolean) => {
      ctx.set({ statusPopoverOpen: open });
      if (open) {
        void ctx.get().refreshBranchStatus({ forceRefresh: false });
        void ctx.get().loadLinkedThreads();
        void ctx.get().loadReviewThreads();
      }
    },

    // Opens the PR status/checks popover (closing the create dialog if idle) and refreshes linked threads.
    openStatusPopover: () => {
      if (
        !ctx.get().creating &&
        !ctx.get().pushingBeforeCreate &&
        ctx.get().dialogOpen
      ) {
        cancelActivePrDraftGeneration(ctx);
        ctx.gens.dialogSession += 1;
        ctx.gens.prepare += 1;
        ctx.set({ ...EMPTY_DIALOG_STATE, statusPopoverOpen: true });
      } else {
        ctx.set({ statusPopoverOpen: true });
      }
      void ctx.get().refreshBranchStatus({ forceRefresh: false });
      void ctx.get().loadLinkedThreads();
      void ctx.get().loadReviewThreads();
    },

    ...createPullRequestFormActions(ctx),
    submitCreatePullRequest: () => executeSubmitCreatePullRequest(ctx),
    pushAndCreatePullRequest: () => executePushAndCreatePullRequest(ctx),
    cancelPushBeforeCreate: () => executeCancelPushBeforeCreate(ctx),
  };
}
