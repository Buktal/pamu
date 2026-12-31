/**
 * Draft-safe historical "Edit & resend" controller preserving structured `Turn.references`
 * via `validateWorkspaceReferences` and surfacing a non-blocking toast when historical
 * `Turn.attachments` cannot be auto-reattached.
 */

import type {
  SkillReference,
  StagedAttachment,
  TurnAttachmentMeta,
  WorkspaceReference,
} from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { validateWorkspaceReferences } from "@/agent/client";
import type { ComposerAttachmentItem } from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import type { SelectionQuotePayload } from "@/lib/selection-quotes";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import { appToast, useDraftStore, useSelectionQuoteStore } from "@/state";
import { finishQueuedFollowupEditInComposer } from "./followupQueueOperations";
import { useFollowupQueueStore } from "./followupQueueStore";
import { buildComposerRichDraftFallback } from "./submissionRecovery";

export interface EditAndResendSource {
  turnId?: string;
  prompt: string;
  references: readonly WorkspaceReference[];
  skills?: readonly SkillReference[];
  attachments: readonly TurnAttachmentMeta[];
  quotes?: readonly SelectionQuotePayload[];
}

export interface PendingChildComposerHydration {
  source: EditAndResendSource;
  stagedAttachments: readonly StagedAttachment[];
  skippedAttachmentCount: number;
  attachmentsNoticeMessage?: string;
}

export interface ApplyEditAndResendParams {
  threadId: string;
  workspaceId: string | null;
  worktreePath: string | null;
  source: EditAndResendSource;
  stagedAttachments?: readonly StagedAttachment[];
  skippedAttachmentCount?: number;
  editorHandle?: ComposerEditorHandle | null;
  attachmentsNoticeMessage: string;
  isStillActive?: () => boolean;
}

const validationSeqByThread = new LRUCache<string, number>({
  max: MAX_CACHED_THREADS,
});
const pendingChildHydrationByThread = new LRUCache<
  string,
  PendingChildComposerHydration
>({
  max: MAX_CACHED_THREADS,
});

// Clears per-thread edit-and-resend validation counters and pending child hydration payloads.
export function clearThreadEditAndResendState(threadId: string): void {
  validationSeqByThread.delete(threadId);
  pendingChildHydrationByThread.delete(threadId);
}

// Schedules a one-shot composer hydration for a newly created child thread (e.g. after unified rewind).
export function scheduleChildThreadComposerHydration(
  threadId: string,
  payload: PendingChildComposerHydration,
): void {
  pendingChildHydrationByThread.set(threadId, payload);
}

// Consumes and removes any scheduled child-thread composer hydration payload for `threadId`.
export function consumeChildThreadComposerHydration(
  threadId: string,
): PendingChildComposerHydration | null {
  const payload = pendingChildHydrationByThread.get(threadId) ?? null;
  if (payload) {
    pendingChildHydrationByThread.delete(threadId);
  }
  return payload;
}

// Clears all scheduled child-thread composer hydration payloads (for tests).
export function clearPendingChildThreadComposerHydrations(): void {
  pendingChildHydrationByThread.clear();
}

// Converts backend-cloned `StagedAttachment` records into ready `ComposerAttachmentItem` entries.
export function stagedAttachmentsToComposerItems(
  staged: readonly StagedAttachment[],
): ComposerAttachmentItem[] {
  return staged.map((entry, idx) => ({
    id: `rewind-${entry.id}`,
    stagedId: entry.id,
    fileName: entry.fileName,
    mimeType: entry.mimeType,
    sizeBytes: entry.sizeBytes,
    source: entry.source,
    status: "ready",
    error: null,
    thumbnailDataUrl: entry.thumbnailDataUrl ?? null,
    retryInput: {
      kind: "inlineBytes",
      fileName: entry.fileName,
      mimeType: entry.mimeType,
      dataBase64: "",
      source: entry.source,
    },
    order: idx + 1,
  }));
}

// Allocates the next monotonic reference-validation token for `threadId`.
function nextValidationSeq(threadId: string): number {
  const next = (validationSeqByThread.get(threadId) ?? 0) + 1;
  validationSeqByThread.set(threadId, next);
  return next;
}

// Invalidates any in-flight Edit & Resend reference validation callback for `threadId`.
export function invalidateEditAndResendValidation(threadId: string): void {
  validationSeqByThread.delete(threadId);
}

// Clears all pending Edit & Resend reference-validation sequence counters.
export function clearEditAndResendValidation(): void {
  validationSeqByThread.clear();
}

// Reports whether the thread composer holds an active follow-up edit, unsent text, references, or staged attachments.
export function hasUnsentComposerDraft(
  threadId: string,
  editorHandle?: ComposerEditorHandle | null,
): boolean {
  if (useFollowupQueueStore.getState().editingByThread[threadId]) {
    return true;
  }
  const snapshot = editorHandle?.getSnapshot();
  if (
    snapshot &&
    (snapshot.text.trim().length > 0 ||
      snapshot.references.length > 0 ||
      snapshot.skills.length > 0)
  ) {
    return true;
  }
  const drafts = useDraftStore.getState();
  const persistedText = drafts.threadDrafts[threadId] ?? "";
  const persistedRefs = drafts.threadRichDrafts[threadId]?.references ?? [];
  const persistedSkills = drafts.threadRichDrafts[threadId]?.skills ?? [];
  if (
    persistedText.trim().length > 0 ||
    persistedRefs.length > 0 ||
    persistedSkills.length > 0
  ) {
    return true;
  }
  const staged = useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  if (staged.length > 0) return true;
  const quotes =
    useSelectionQuoteStore.getState().quotesByScope[threadId] ?? [];
  return quotes.length > 0;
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
    stagedAttachments,
    skippedAttachmentCount,
    editorHandle,
    attachmentsNoticeMessage,
    isStillActive,
  } = params;

  const requestSeq = nextValidationSeq(threadId);

  // Cancel any active queued follow-up edit session first so its isolated edit scope is torn down
  // and the historical turn replaces the parked thread draft cleanly instead of the edit buffer.
  if (useFollowupQueueStore.getState().editingByThread[threadId]) {
    const cancelled = await finishQueuedFollowupEditInComposer({
      threadId,
      mode: "cancel",
      editorHandle,
    });
    if (!cancelled) return;
  }
  if (validationSeqByThread.get(threadId) !== requestSeq) return;
  if (isStillActive && !isStillActive()) return;

  if (stagedAttachments && stagedAttachments.length > 0) {
    useComposerAttachmentStore
      .getState()
      .replaceScopeItems(
        threadId,
        stagedAttachmentsToComposerItems(stagedAttachments),
        { protectExistingStagedIds: true },
      );
  } else {
    const staged = useComposerAttachmentStore.getState().scopes[threadId] ?? [];
    if (staged.length > 0) {
      useComposerAttachmentStore
        .getState()
        .clearScope(threadId, { cancelRemote: true });
    }
  }

  const references = [...source.references];
  const skills = [...(source.skills ?? [])];
  const loaded =
    editorHandle?.loadDraft({
      text: source.prompt,
      richDraft: null,
      references,
      skills,
    }) ?? null;
  const expectedText = loaded ? loaded.text : source.prompt;

  if (loaded) {
    useDraftStore.getState().setThreadDraft(threadId, loaded.text, {
      editorStateJson: loaded.editorStateJson,
      references: loaded.references,
      ...(loaded.skills.length > 0 ? { skills: loaded.skills } : {}),
    });
  } else {
    useDraftStore
      .getState()
      .setThreadDraft(
        threadId,
        source.prompt,
        references.length > 0 || skills.length > 0
          ? buildComposerRichDraftFallback(null, references, skills)
          : null,
      );
  }
  useSelectionQuoteStore
    .getState()
    .replaceQuotes(threadId, source.quotes ?? []);
  useDraftStore.getState().setThreadSendError(threadId, null);
  editorHandle?.focus();

  const shouldNotifyUnreattached =
    stagedAttachments !== undefined
      ? (skippedAttachmentCount ?? 0) > 0
      : source.attachments.length > 0;
  if (shouldNotifyUnreattached) {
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
    if (validationSeqByThread.get(threadId) !== requestSeq) return;
    if (isStillActive && !isStillActive()) return;
    if (useFollowupQueueStore.getState().editingByThread[threadId]) return;
    const currentText =
      editorHandle?.getSnapshot().text ??
      useDraftStore.getState().threadDrafts[threadId] ??
      "";
    if (currentText !== expectedText) return;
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
  const mountedRef = useRef(true);
  const activeThreadIdRef = useRef(threadId);
  activeThreadIdRef.current = threadId;

  useEffect(() => {
    mountedRef.current = true;
    activeThreadIdRef.current = threadId;
    setPendingEditAndResend(null);

    const pendingHydration = consumeChildThreadComposerHydration(threadId);
    if (pendingHydration) {
      void applyEditAndResendToComposer({
        threadId,
        workspaceId,
        worktreePath,
        source: pendingHydration.source,
        stagedAttachments: pendingHydration.stagedAttachments,
        skippedAttachmentCount: pendingHydration.skippedAttachmentCount,
        editorHandle: composerEditorRef.current,
        attachmentsNoticeMessage:
          pendingHydration.attachmentsNoticeMessage ?? attachmentsNoticeMessage,
        isStillActive: () =>
          mountedRef.current && activeThreadIdRef.current === threadId,
      });
    }

    return () => {
      mountedRef.current = false;
      invalidateEditAndResendValidation(threadId);
    };
  }, [
    attachmentsNoticeMessage,
    composerEditorRef,
    threadId,
    workspaceId,
    worktreePath,
  ]);

  const isStillActive = useCallback(
    () => mountedRef.current && activeThreadIdRef.current === threadId,
    [threadId],
  );

  const handleEditAndResend = useCallback(
    (source: EditAndResendSource) => {
      const outcome = requestEditAndResend({
        threadId,
        workspaceId,
        worktreePath,
        source,
        editorHandle: composerEditorRef.current,
        attachmentsNoticeMessage,
        isStillActive,
      });
      if (outcome === "confirm_required") {
        setPendingEditAndResend(source);
      }
    },
    [
      attachmentsNoticeMessage,
      composerEditorRef,
      isStillActive,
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
      isStillActive,
    });
  }, [
    attachmentsNoticeMessage,
    composerEditorRef,
    isStillActive,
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
