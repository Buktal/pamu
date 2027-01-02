/**
 * Thin React hook wiring HomeView first-turn submission onto the shared headless
 * `submitComposerTurn` pipeline, `workspaceCommands`, and managed Worktree create/reuse strategies.
 */

import type {
  PermissionMode,
  ThreadWorktreeStrategy,
  Workspace,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { type RefObject, useCallback } from "react";
import { useTranslation } from "react-i18next";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  homeAttachmentScope,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
} from "@/features/threads/composer";
import { annotateReferencesBeforeSubmit } from "@/features/threads/composer-editor/annotateReferencesBeforeSubmit";
import {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  type TurnSubmitGuard,
} from "@/features/threads/submission";
import {
  createWorkspaceThread,
  openWorkspaceWithPicker,
  refreshWorkspaces,
} from "@/features/workspace/workspaceCommands";
import {
  type HomeWorktreeSelection,
  type StartNewWorktreeCreationRequest,
  validatePullRequestReferenceInput,
  validateWorktreeCustomBranchName,
} from "@/features/workspace/worktree-creation";
import { serializePromptWithQuotes } from "@/lib/selection-quotes";
import { homeQuoteScope, useDraftStore, useSelectionQuoteStore } from "@/state";

export interface UseHomeSubmissionParams {
  busy: boolean;
  canSubmitAttachments: boolean;
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  needsSetup: boolean;
  hasDraft: boolean;
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  worktreeSelection: HomeWorktreeSelection;
  submitGuardRef: RefObject<TurnSubmitGuard>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  clearSubmittedAttachments: () => void;
  onStartNewWorktreeCreation: (
    request: StartNewWorktreeCreationRequest,
  ) => void;
  setDraft: (draft: string) => void;
  setRichDraft: (richDraft: ComposerRichDraftPayload | null) => void;
  setComposerError: (error: string | null) => void;
  setNoticeVisible: (visible: boolean) => void;
  setIsSubmitting: (submitting: boolean) => void;
}

export interface ExecuteHomeNewWorktreeSubmissionParams {
  activeWorkspace: Workspace;
  hasDraft: boolean;
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  worktreeSelection: { branchName: string; startRef: string | null };
  guard: TurnSubmitGuard;
  editorHandle: ComposerEditorHandle | null;
  onStartNewWorktreeCreation: (
    request: StartNewWorktreeCreationRequest,
  ) => void;
  setComposerError: (error: string | null) => void;
  setIsSubmitting: (submitting: boolean) => void;
  messages: {
    customBranchReserved: string;
    customBranchTooLong: string;
    customBranchInvalidChars: string;
  };
  validateReferences?: typeof annotateReferencesBeforeSubmit;
}

// Collects draft snapshot, staged attachments, validated `@` references, and selection quotes for a launch.
async function collectHomeLaunchDraftPayload(params: {
  activeWorkspace: Workspace;
  hasDraft: boolean;
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  editorHandle: ComposerEditorHandle | null;
  validateReferences: typeof annotateReferencesBeforeSubmit;
}) {
  const snapshot = readComposerSubmissionSnapshot({
    editorHandle: params.editorHandle,
    fallbackText: params.draft,
    fallbackRichDraft: params.richDraft,
  });
  const readyAttachments = toTurnAttachmentMetas(
    useComposerAttachmentStore.getState().scopes[
      homeAttachmentScope(params.activeWorkspace.id)
    ] ?? [],
  );
  let validatedReferences = snapshot.references;
  if (params.hasDraft && snapshot.references.length > 0) {
    const refCheck = await params.validateReferences({
      workspaceId: params.activeWorkspace.id,
      worktreePath: null,
      references: snapshot.references,
      applyValidations: (validations) =>
        params.editorHandle?.applyReferenceValidations(validations) ?? 0,
    });
    validatedReferences = refCheck.references;
  }
  const pendingQuotes =
    useSelectionQuoteStore.getState().quotesByScope[
      homeQuoteScope(params.activeWorkspace.id)
    ] ?? [];
  const promptWithQuotes = serializePromptWithQuotes(
    snapshot.prompt,
    pendingQuotes,
  );
  return {
    promptText: params.hasDraft ? promptWithQuotes : "",
    richDraft: params.hasDraft ? snapshot.richDraft : null,
    attachments: params.hasDraft ? readyAttachments : [],
    references: params.hasDraft ? validatedReferences : [],
  };
}

// Guards and validates a PR / MR checkout Home submission across async `@` reference checks.
export async function executeHomePrCheckoutSubmission(params: {
  activeWorkspace: Workspace;
  hasDraft: boolean;
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  prReference: string;
  guard: TurnSubmitGuard;
  editorHandle: ComposerEditorHandle | null;
  onStartNewWorktreeCreation: (
    request: StartNewWorktreeCreationRequest,
  ) => void;
  setComposerError: (error: string | null) => void;
  setIsSubmitting: (submitting: boolean) => void;
  messages: { prReferenceRequired: string; prReferenceInvalid: string };
  validateReferences?: typeof annotateReferencesBeforeSubmit;
}): Promise<boolean> {
  if (!params.guard.tryEnterPreparation()) return false;
  params.setIsSubmitting(true);
  try {
    const validated = validatePullRequestReferenceInput(params.prReference);
    if (!validated.ok) {
      params.setComposerError(
        validated.reason === "empty"
          ? params.messages.prReferenceRequired
          : params.messages.prReferenceInvalid,
      );
      return false;
    }
    params.setComposerError(null);
    const payload = await collectHomeLaunchDraftPayload({
      activeWorkspace: params.activeWorkspace,
      hasDraft: params.hasDraft,
      draft: params.draft,
      richDraft: params.richDraft,
      editorHandle: params.editorHandle,
      validateReferences:
        params.validateReferences ?? annotateReferencesBeforeSubmit,
    });
    params.onStartNewWorktreeCreation({
      workspace: params.activeWorkspace,
      startRef: null,
      branchName: null,
      prReference: validated.reference,
      ...payload,
      hasDraft: params.hasDraft,
      execution: {
        instanceId: params.instanceId,
        permissionMode: params.permissionMode,
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
      },
    });
    return true;
  } finally {
    params.guard.leavePreparation();
    params.setIsSubmitting(false);
  }
}

// Guards and validates a new-worktree Home submission across async `@` reference checks.
export async function executeHomeNewWorktreeSubmission(
  params: ExecuteHomeNewWorktreeSubmissionParams,
): Promise<boolean> {
  const {
    activeWorkspace,
    hasDraft,
    draft,
    richDraft,
    instanceId,
    permissionMode,
    modelId,
    reasoningEffort,
    worktreeSelection,
    guard,
    editorHandle,
    onStartNewWorktreeCreation,
    setComposerError,
    setIsSubmitting,
    messages,
    validateReferences = annotateReferencesBeforeSubmit,
  } = params;
  if (!guard.tryEnterPreparation()) return false;
  setIsSubmitting(true);
  try {
    const validatedBranch = validateWorktreeCustomBranchName(
      worktreeSelection.branchName,
    );
    if (!validatedBranch.ok) {
      setComposerError(
        validatedBranch.reason === "reserved"
          ? messages.customBranchReserved
          : validatedBranch.reason === "too_long"
            ? messages.customBranchTooLong
            : messages.customBranchInvalidChars,
      );
      return false;
    }

    setComposerError(null);
    const payload = await collectHomeLaunchDraftPayload({
      activeWorkspace,
      hasDraft,
      draft,
      richDraft,
      editorHandle,
      validateReferences,
    });

    onStartNewWorktreeCreation({
      workspace: activeWorkspace,
      startRef: worktreeSelection.startRef,
      branchName: validatedBranch.branchName,
      ...payload,
      hasDraft,
      execution: {
        instanceId,
        permissionMode,
        modelId,
        reasoningEffort,
      },
    });
    return true;
  } finally {
    guard.leavePreparation();
    setIsSubmitting(false);
  }
}

type HomeSubmissionTranslator = TFunction;

// Resolves existing-worktree strategy and target execution path, surfacing validation errors when unset.
function resolveExistingWorktreeStrategy(
  worktreeSelection: HomeWorktreeSelection,
  setComposerError: (error: string | null) => void,
  t: HomeSubmissionTranslator,
):
  | {
      ok: true;
      worktreeStrategy: ThreadWorktreeStrategy | null;
      targetWorktreePath: string | null;
    }
  | { ok: false } {
  if (!worktreeSelection.enabled || worktreeSelection.mode !== "existing") {
    return { ok: true, worktreeStrategy: null, targetWorktreePath: null };
  }
  if (!worktreeSelection.worktreePath) {
    setComposerError(t("worktreeFlow.existingRequiredError"));
    return { ok: false };
  }
  return {
    ok: true,
    targetWorktreePath: worktreeSelection.worktreePath,
    worktreeStrategy: {
      mode: "existing_worktree",
      worktreePath: worktreeSelection.worktreePath,
    },
  };
}

// Dispatches a first-turn Home draft onto the shared composer submission pipeline.
async function submitHomeDraftTurn(
  params: UseHomeSubmissionParams,
  activeWorkspace: Workspace,
  targetWorktreePath: string | null,
  worktreeStrategy: ThreadWorktreeStrategy | null,
  t: HomeSubmissionTranslator,
): Promise<void> {
  const {
    draft,
    richDraft,
    instanceId,
    permissionMode,
    modelId,
    reasoningEffort,
    submitGuardRef,
    composerEditorRef,
    clearSubmittedAttachments,
    setDraft,
    setRichDraft,
    setComposerError,
    setNoticeVisible,
    setIsSubmitting,
  } = params;

  setComposerError(null);
  await submitComposerTurn({
    canSubmit: true,
    guard: submitGuardRef.current,
    workspacePath: targetWorktreePath ?? activeWorkspace.path,
    workspaceId: activeWorkspace.id,
    worktreePath: targetWorktreePath,
    quoteScopeId: homeQuoteScope(activeWorkspace.id),
    execution: {
      instanceId,
      permissionMode,
      modelId,
      reasoningEffort,
    },
    readSnapshot: () =>
      readComposerSubmissionSnapshot({
        editorHandle: composerEditorRef.current,
        fallbackText: draft,
        fallbackRichDraft: richDraft,
      }),
    readReadyAttachments: () =>
      toTurnAttachmentMetas(
        useComposerAttachmentStore.getState().scopes[
          homeAttachmentScope(activeWorkspace.id)
        ] ?? [],
      ),
    applyReferenceValidations: (validations) =>
      composerEditorRef.current?.applyReferenceValidations(validations) ?? 0,
    resolveTargetThreadId: async () => {
      const created = await createWorkspaceThread({
        workspace: activeWorkspace,
        instanceId,
        permissionMode,
        modelId,
        reasoningEffort,
        worktreeStrategy,
      });
      return created?.id ?? null;
    },
    onSubmittingChange: setIsSubmitting,
    onBeforeSend: (threadId) => {
      // Creating the thread already navigates out of HomeView; clear Home's local draft immediately so returning
      // to Home while the first turn is in flight never shows a stale prompt (failures hand off to ThreadView).
      setDraft("");
      setRichDraft(null);
      setComposerError(null);
      composerEditorRef.current?.clear();
      setNoticeVisible(false);
      useDraftStore.getState().setThreadSendError(threadId, null);
    },
    onSuccess: (_threadId, hasAttachments) => {
      if (hasAttachments) {
        clearSubmittedAttachments();
      }
    },
    onFailure: (message, ctx) => {
      if (ctx.threadId && ctx.submission) {
        handoffFailedHomeSubmission({
          threadId: ctx.threadId,
          workspaceId: activeWorkspace.id,
          submission: ctx.submission,
          richDraft: ctx.richDraft,
          hasAttachments: ctx.hasAttachments,
          errorMessage: message,
        });
      } else {
        setComposerError(message);
      }
    },
    onAfterSuccess: async () => {
      await refreshWorkspaces();
    },
    fallbackError: t("errors.sendTurnFailed"),
  });
}

// Routes a Home submission across picker prompts, new worktree creation, empty thread creation, and draft sends.
async function executeHomeSubmission(
  params: UseHomeSubmissionParams,
  t: HomeSubmissionTranslator,
): Promise<void> {
  const {
    busy,
    canSubmitAttachments,
    activeWorkspace,
    hostActionsAvailable,
    needsSetup,
    hasDraft,
    draft,
    richDraft,
    instanceId,
    permissionMode,
    modelId,
    reasoningEffort,
    worktreeSelection,
    submitGuardRef,
    composerEditorRef,
    onStartNewWorktreeCreation,
    setComposerError,
    setNoticeVisible,
    setIsSubmitting,
  } = params;

  if (busy || !canSubmitAttachments) return;
  if (!activeWorkspace) {
    setNoticeVisible(true);
    if (hostActionsAvailable) {
      await openWorkspaceWithPicker();
    }
    return;
  }
  if (!activeWorkspace.available || (needsSetup && hasDraft)) {
    setNoticeVisible(true);
    return;
  }

  if (worktreeSelection.enabled && worktreeSelection.mode === "pr") {
    await executeHomePrCheckoutSubmission({
      activeWorkspace,
      hasDraft,
      draft,
      richDraft,
      instanceId,
      permissionMode,
      modelId,
      reasoningEffort,
      prReference: worktreeSelection.prReference,
      guard: submitGuardRef.current,
      editorHandle: composerEditorRef.current,
      onStartNewWorktreeCreation,
      setComposerError,
      setIsSubmitting,
      messages: {
        prReferenceRequired: t("worktreeFlow.prReferenceRequiredError"),
        prReferenceInvalid: t("worktreeFlow.prReferenceInvalidError"),
      },
    });
    return;
  }

  if (worktreeSelection.enabled && worktreeSelection.mode === "new") {
    await executeHomeNewWorktreeSubmission({
      activeWorkspace,
      hasDraft,
      draft,
      richDraft,
      instanceId,
      permissionMode,
      modelId,
      reasoningEffort,
      worktreeSelection,
      guard: submitGuardRef.current,
      editorHandle: composerEditorRef.current,
      onStartNewWorktreeCreation,
      setComposerError,
      setIsSubmitting,
      messages: {
        customBranchReserved: t("worktreeFlow.customBranchReserved"),
        customBranchTooLong: t("worktreeFlow.customBranchTooLong"),
        customBranchInvalidChars: t("worktreeFlow.customBranchInvalidChars"),
      },
    });
    return;
  }

  const resolved = resolveExistingWorktreeStrategy(
    worktreeSelection,
    setComposerError,
    t,
  );
  if (!resolved.ok) return;

  if (!hasDraft) {
    const created = await createWorkspaceThread({
      workspace: activeWorkspace,
      instanceId,
      permissionMode,
      modelId,
      reasoningEffort,
      worktreeStrategy: resolved.worktreeStrategy,
    });
    if (created) setNoticeVisible(false);
    return;
  }

  await submitHomeDraftTurn(
    params,
    activeWorkspace,
    resolved.targetWorktreePath,
    resolved.worktreeStrategy,
    t,
  );
}

// Returns the async submit handler supporting workspace root, existing Worktree reuse, and new Worktree creation.
export function useHomeSubmission(params: UseHomeSubmissionParams) {
  const { t } = useTranslation();

  return useCallback(() => executeHomeSubmission(params, t), [params, t]);
}
