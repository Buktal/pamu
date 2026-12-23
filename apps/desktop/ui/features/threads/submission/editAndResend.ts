/**
 * Draft-safe historical "Edit & resend" controller preserving structured `Turn.references`
 * via `validateWorkspaceReferences` and surfacing a non-blocking toast when historical
 * `Turn.attachments` cannot be auto-reattached.
 */

import type { TurnAttachmentMeta, WorkspaceReference } from "@pamu/contracts";
import { type RefObject, useCallback, useState } from "react";
import { validateWorkspaceReferences } from "@/agent/client";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { appToast, useDraftStore } from "@/state";
import { buildComposerRichDraftFallback } from "./submissionRecovery";

export interface EditAndResendSource {
  prompt: string;
  references: readonly WorkspaceReference[];
  attachments: readonly TurnAttachmentMeta[];
}

export interface ApplyEditAndResendParams {
  threadId: string;
  workspaceId: string | null;
  worktreePath: string | null;
  source: EditAndResendSource;
  editorHandle?: ComposerEditorHandle | null;
  attachmentsNoticeMessage: string;
}

// Reports whether the thread composer currently holds unsent text, references, or staged attachments.
export function hasUnsentComposerDraft(
  threadId: string,
  editorHandle?: ComposerEditorHandle | null,
): boolean {
  const snapshot = editorHandle?.getSnapshot();
  if (snapshot) {
    if (snapshot.text.trim().length > 0 || snapshot.references.length > 0) {
      return true;
    }
  } else {
    const drafts = useDraftStore.getState();
    const persistedText = drafts.threadDrafts[threadId] ?? "";
    const persistedRefs = drafts.threadRichDrafts[threadId]?.references ?? [];
    if (persistedText.trim().length > 0 || persistedRefs.length > 0) {
      return true;
    }
  }
  const staged = useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  return staged.length > 0;
}

// Loads a historical turn's prompt and references into the composer, re-validates references, and notifies about attachments.
export async function applyEditAndResendToComposer(
  params: ApplyEditAndResendParams,
): Promise<void> {
  const {
    threadId,
    workspaceId,
    worktreePath,
    source,
    editorHandle,
    attachmentsNoticeMessage,
  } = params;

  const staged = useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  if (staged.length > 0) {
    useComposerAttachmentStore
      .getState()
      .clearScope(threadId, { cancelRemote: true });
  }

  const references = [...source.references];
  const loaded =
    editorHandle?.loadDraft({
      text: source.prompt,
      richDraft: null,
      references,
    }) ?? null;

  if (loaded) {
    useDraftStore.getState().setThreadDraft(threadId, loaded.text, {
      editorStateJson: loaded.editorStateJson,
      references: loaded.references,
    });
  } else {
    useDraftStore
      .getState()
      .setThreadDraft(
        threadId,
        source.prompt,
        references.length > 0
          ? buildComposerRichDraftFallback(null, references)
          : null,
      );
  }
  useDraftStore.getState().setThreadSendError(threadId, null);
  editorHandle?.focus();

  if (source.attachments.length > 0) {
    appToast.info(attachmentsNoticeMessage);
  }

  if (references.length === 0 || !workspaceId) {
    return;
  }

  try {
    const validations = await validateWorkspaceReferences({
      workspaceId,
      worktreePath,
      references,
    });
    editorHandle?.applyReferenceValidations(validations);
  } catch {
    // Preserve loaded prompt and reference tokens even if background re-validation fails.
  }
}

// Evaluates whether editing a historical turn requires overwriting confirmation or can apply immediately.
export function requestEditAndResend(
  params: ApplyEditAndResendParams,
): "confirm_required" | "applied" {
  if (hasUnsentComposerDraft(params.threadId, params.editorHandle)) {
    return "confirm_required";
  }
  void applyEditAndResendToComposer(params);
  return "applied";
}

// React hook managing pending overwrite confirmation state and draft-safe historical edit-and-resend actions.
export function useEditAndResendControls(params: {
  threadId: string;
  workspaceId: string | null;
  worktreePath: string | null;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  attachmentsNoticeMessage: string;
}) {
  const {
    threadId,
    workspaceId,
    worktreePath,
    composerEditorRef,
    attachmentsNoticeMessage,
  } = params;
  const [pendingEditAndResend, setPendingEditAndResend] =
    useState<EditAndResendSource | null>(null);

  const handleEditAndResend = useCallback(
    (source: EditAndResendSource) => {
      const outcome = requestEditAndResend({
        threadId,
        workspaceId,
        worktreePath,
        source,
        editorHandle: composerEditorRef.current,
        attachmentsNoticeMessage,
      });
      if (outcome === "confirm_required") {
        setPendingEditAndResend(source);
      }
    },
    [
      attachmentsNoticeMessage,
      composerEditorRef,
      threadId,
      workspaceId,
      worktreePath,
    ],
  );

  const confirmEditAndResend = useCallback(() => {
    if (!pendingEditAndResend) return;
    const source = pendingEditAndResend;
    setPendingEditAndResend(null);
    void applyEditAndResendToComposer({
      threadId,
      workspaceId,
      worktreePath,
      source,
      editorHandle: composerEditorRef.current,
      attachmentsNoticeMessage,
    });
  }, [
    attachmentsNoticeMessage,
    composerEditorRef,
    pendingEditAndResend,
    threadId,
    workspaceId,
    worktreePath,
  ]);

  const cancelEditAndResend = useCallback(() => {
    setPendingEditAndResend(null);
  }, []);

  return {
    handleEditAndResend,
    pendingEditAndResend,
    confirmEditAndResend,
    cancelEditAndResend,
  };
}
