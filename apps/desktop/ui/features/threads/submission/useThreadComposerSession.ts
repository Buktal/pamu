/**
 * Per-thread composer draft hydration/flush and isolated follow-up edit attachment scoping for `ThreadView`.
 */

import type { ProviderCapabilities } from "@pamu/contracts";
import { type RefObject, useCallback, useEffect } from "react";
import { toTurnAttachmentMetas } from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { useComposerAttachments } from "@/features/threads/composer-attachments/useComposerAttachments";
import type {
  ComposerEditorChange,
  ComposerEditorHandle,
} from "@/features/threads/composer-editor/ComposerEditor";
import { serializePromptWithQuotes } from "@/lib/selection-quotes";
import { useDraftStore, useSelectionQuoteStore } from "@/state";
import {
  followupEditAttachmentScope,
  useFollowupQueueStore,
} from "./followupQueueStore";
import { isThreadComposerAttachmentsDisabled } from "./threadActivityModel";

// Hydrates/flushes one thread's persisted draft store slice and exposes bound draft selectors.
function useThreadDraftBinding(threadId: string) {
  const draft = useDraftStore((state) => state.threadDrafts[threadId] ?? "");
  const richDraft = useDraftStore(
    (state) => state.threadRichDrafts[threadId] ?? null,
  );
  const draftTruncated = useDraftStore((state) =>
    Boolean(state.threadDraftTruncated[threadId]),
  );
  const draftError = useDraftStore(
    (state) => state.threadDraftErrors[threadId] ?? null,
  );
  const sendError = useDraftStore(
    (state) => state.threadSendErrors[threadId] ?? null,
  );
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const clearThreadDraftError = useDraftStore(
    (state) => state.clearThreadDraftError,
  );
  const dismissThreadDraftTruncated = useDraftStore(
    (state) => state.dismissThreadDraftTruncated,
  );
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);

  useEffect(() => {
    void useDraftStore.getState().hydrateThreadDraft(threadId);
    return () => {
      void useDraftStore.getState().flushThreadDraft(threadId);
    };
  }, [threadId]);

  return {
    draft,
    richDraft,
    draftTruncated,
    draftError,
    sendError,
    setThreadDraft,
    clearThreadDraftError,
    dismissThreadDraftTruncated,
    setThreadSendError,
  };
}

// Coordinates persisted thread drafts, active composer attachment scoping, and edit-slot routing.
export function useThreadComposerSession(params: {
  threadId: string;
  providerId: string;
  capabilities: ProviderCapabilities;
  workspacePath: string | null;
  workspaceId: string | null;
  worktreePath: string | null;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  isArchived: boolean;
  effectiveDeletedBlock: boolean;
  worktreeMissing: boolean;
  exitSettling: boolean;
  hasPendingRequests: boolean;
}) {
  const { threadId } = params;
  const draftSlice = useThreadDraftBinding(threadId);
  const editingQueuedSession = useFollowupQueueStore(
    (state) => state.editingByThread[threadId] ?? null,
  );
  const realUnsentAttachmentCount = useComposerAttachmentStore(
    (state) => state.scopes[threadId]?.length ?? 0,
  );
  const pendingQuoteCount = useSelectionQuoteStore(
    (state) => state.quotesByScope[threadId]?.length ?? 0,
  );
  const quoteFocusSeq = useSelectionQuoteStore(
    (state) => state.focusSeqByScope[threadId] ?? 0,
  );

  useEffect(() => {
    if (quoteFocusSeq > 0) {
      params.composerEditorRef.current?.focus();
    }
  }, [params.composerEditorRef, quoteFocusSeq]);
  const activeAttachmentScope = editingQueuedSession
    ? followupEditAttachmentScope(threadId)
    : threadId;

  const attachments = useComposerAttachments({
    scopeKey: activeAttachmentScope,
    providerId: params.providerId,
    capabilities: params.capabilities,
    workspacePath: params.workspacePath,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    editorRef: params.composerEditorRef,
    disabled: isThreadComposerAttachmentsDisabled({
      isArchived: params.isArchived,
      isInstanceDeleted: params.effectiveDeletedBlock,
      worktreeMissing: params.worktreeMissing,
      exitSettling: params.exitSettling,
    }),
    // Keep in-workspace `@` reference drops enabled while streaming (consistent with typing and File Explorer insertion).
    allowWorkspaceDrops:
      !params.isArchived &&
      !params.effectiveDeletedBlock &&
      !params.worktreeMissing &&
      !params.exitSettling &&
      !params.hasPendingRequests,
  });

  const readReadyAttachments = useCallback(() => {
    const items = useComposerAttachmentStore.getState().scopes[threadId] ?? [];
    return toTurnAttachmentMetas(items);
  }, [threadId]);

  const hasTextOrRefs =
    draftSlice.draft.trim().length > 0 ||
    (draftSlice.richDraft?.references.length ?? 0) > 0 ||
    (draftSlice.richDraft?.skills?.length ?? 0) > 0;

  return {
    draft: draftSlice.draft,
    richDraft: draftSlice.richDraft,
    draftTruncated: draftSlice.draftTruncated,
    draftError: draftSlice.draftError,
    sendError: draftSlice.sendError,
    editingQueuedSession,
    attachments,
    readReadyAttachments,
    hasSubmitContent:
      hasTextOrRefs ||
      attachments.readyMetas.length > 0 ||
      pendingQuoteCount > 0,
    hasUnsentDraft:
      hasTextOrRefs || realUnsentAttachmentCount > 0 || pendingQuoteCount > 0,
    applyDraftChange: (
      change: ComposerEditorChange,
      onDraftChanged: (text: string) => void,
    ) => {
      const nextRichDraft = {
        editorStateJson: change.editorStateJson,
        references: change.references,
        ...(change.skills.length > 0 ? { skills: change.skills } : {}),
      };
      if (useFollowupQueueStore.getState().editingByThread[threadId]) {
        useFollowupQueueStore
          .getState()
          .updateEditingDraft(threadId, change.text, nextRichDraft);
      } else {
        draftSlice.setThreadDraft(threadId, change.text, nextRichDraft);
        const pendingQuotes =
          useSelectionQuoteStore.getState().quotesByScope[threadId] ?? [];
        onDraftChanged(serializePromptWithQuotes(change.text, pendingQuotes));
      }
      if (draftSlice.sendError && !change.hasInvalidReferences) {
        draftSlice.setThreadSendError(threadId, null);
      }
    },
    flushDraft: () => {
      if (useFollowupQueueStore.getState().editingByThread[threadId]) return;
      void useDraftStore.getState().flushThreadDraft(threadId);
    },
    dismissDraftTruncated: () =>
      draftSlice.dismissThreadDraftTruncated(threadId),
    dismissDraftError: () => draftSlice.clearThreadDraftError(threadId),
    dismissSendError: () => draftSlice.setThreadSendError(threadId, null),
  };
}
