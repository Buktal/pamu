/**
 * Thin React hook wiring HomeView first-turn submission onto the shared headless
 * `submitComposerTurn` pipeline, `workspaceCommands`, and managed Worktree create/reuse strategies.
 */

import type {
  PermissionMode,
  ThreadWorktreeStrategy,
  Workspace,
} from "@pamu/contracts";
import { type MutableRefObject, type RefObject, useCallback } from "react";
import { useTranslation } from "react-i18next";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  HOME_ATTACHMENT_SCOPE,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
} from "@/features/composer";
import { validateReferencesBeforeSubmit } from "@/features/composer/editor/validateReferencesBeforeSubmit";
import {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  type TurnSubmitGuard,
} from "@/features/threads";
import {
  createWorkspaceThread,
  openWorkspaceWithPicker,
  refreshWorkspaces,
} from "@/features/workspaces";
import {
  type HomeWorktreeSelection,
  type StartNewWorktreeCreationRequest,
  validateWorktreeCustomBranchName,
} from "@/features/worktrees/creation";
import { useDraftStore } from "@/state";

export interface UseHomeSubmissionParams {
  busy: boolean;
  quotaReadOnly: boolean;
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
  submitGuardRef: MutableRefObject<TurnSubmitGuard>;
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

// Returns the async submit handler supporting workspace root, existing Worktree reuse, and new Worktree creation.
export function useHomeSubmission(params: UseHomeSubmissionParams) {
  const { t } = useTranslation();

  return useCallback(async () => {
    const {
      busy,
      quotaReadOnly,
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
      clearSubmittedAttachments,
      onStartNewWorktreeCreation,
      setDraft,
      setRichDraft,
      setComposerError,
      setNoticeVisible,
      setIsSubmitting,
    } = params;

    if (busy || quotaReadOnly || !canSubmitAttachments) return;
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

    if (worktreeSelection.enabled && worktreeSelection.mode === "new") {
      const validatedBranch = validateWorktreeCustomBranchName(
        worktreeSelection.branchName,
      );
      if (!validatedBranch.ok) {
        setComposerError(
          validatedBranch.reason === "reserved"
            ? t("worktreeFlow.customBranchReserved")
            : validatedBranch.reason === "too_long"
              ? t("worktreeFlow.customBranchTooLong")
              : t("worktreeFlow.customBranchInvalidChars"),
        );
        return;
      }

      setComposerError(null);
      const snapshot = readComposerSubmissionSnapshot({
        editorHandle: composerEditorRef.current,
        fallbackText: draft,
        fallbackRichDraft: richDraft,
      });
      const readyAttachments = toTurnAttachmentMetas(
        useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE] ??
          [],
      );

      let validatedReferences = snapshot.references;
      if (hasDraft && snapshot.references.length > 0) {
        const refCheck = await validateReferencesBeforeSubmit({
          workspaceId: activeWorkspace.id,
          worktreePath: null,
          references: snapshot.references,
          applyValidations: (validations) =>
            composerEditorRef.current?.applyReferenceValidations(validations) ??
            0,
        });
        if (!refCheck.ok) {
          setComposerError(
            t("composer.invalidReferencesBlocked", {
              count: refCheck.invalidCount,
            }),
          );
          return;
        }
        validatedReferences = refCheck.references;
      }

      onStartNewWorktreeCreation({
        workspace: activeWorkspace,
        startRef: worktreeSelection.startRef,
        branchName: validatedBranch.branchName,
        promptText: hasDraft ? snapshot.prompt : "",
        richDraft: hasDraft ? snapshot.richDraft : null,
        hasDraft,
        attachments: hasDraft ? readyAttachments : [],
        references: hasDraft ? validatedReferences : [],
        execution: {
          instanceId,
          permissionMode,
          modelId,
          reasoningEffort,
        },
      });
      return;
    }

    let worktreeStrategy: ThreadWorktreeStrategy | null = null;
    let targetWorktreePath: string | null = null;
    if (worktreeSelection.enabled && worktreeSelection.mode === "existing") {
      if (!worktreeSelection.worktreePath) {
        setComposerError(t("worktreeFlow.existingRequiredError"));
        return;
      }
      targetWorktreePath = worktreeSelection.worktreePath;
      worktreeStrategy = {
        mode: "existing_worktree",
        worktreePath: targetWorktreePath,
      };
    }

    if (!hasDraft) {
      const created = await createWorkspaceThread({
        workspace: activeWorkspace,
        instanceId,
        permissionMode,
        modelId,
        reasoningEffort,
        worktreeStrategy,
      });
      if (created) setNoticeVisible(false);
      return;
    }

    setComposerError(null);
    await submitComposerTurn({
      canSubmit: true,
      guard: submitGuardRef.current,
      workspacePath: targetWorktreePath ?? activeWorkspace.path,
      workspaceId: activeWorkspace.id,
      worktreePath: targetWorktreePath,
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
          useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE] ??
            [],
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
      onInvalidReferences: (invalidCount) => {
        setComposerError(
          t("composer.invalidReferencesBlocked", { count: invalidCount }),
        );
      },
      onFailure: (message, ctx) => {
        if (ctx.threadId && ctx.submission) {
          handoffFailedHomeSubmission({
            threadId: ctx.threadId,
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
  }, [params, t]);
}
