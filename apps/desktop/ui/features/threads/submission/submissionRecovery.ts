/**
 * Lossless failure recovery for direct and queued thread turn submissions:
 * restores prompt, rich Lexical tokens, references, and staged attachments when the composer is empty
 * (or unchanged), and otherwise preserves the user's new draft while emitting a persistent error Toast
 * with a one-click full-message copy action.
 */

import type {
  SkillReference,
  TurnAttachmentMeta,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import {
  type ComposerAttachmentItem,
  toTurnAttachmentMetas,
} from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { buildWorkspaceReferenceMarkdown } from "@/features/threads/composer-editor/referenceMarkdown";
import type {
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import { writeClipboardText } from "@/lib/clipboard";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import {
  appToast,
  TOAST_PERSISTENT_TIMEOUT_MS,
  useDraftStore,
  useSelectionQuoteStore,
} from "@/state";
import {
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  type TurnExecutionSettings,
} from "./turnSubmission";
import type { TurnSubmitGuard } from "./turnSubmitGuard";

export type DirectPromptSendOutcome =
  | { status: "sent" }
  | { status: "blocked" }
  | {
      status: "invalid_references";
      invalidCount: number;
      validations: WorkspaceReferenceValidation[];
    }
  | { status: "failed"; message: string };

export interface DirectPromptSendExtras {
  richDraft?: ComposerRichDraftPayload | null;
  attachments?: readonly ComposerAttachmentItem[];
  quotes?: readonly SelectionQuoteItem[];
}

export interface BaseThreadTurnSubmissionParams {
  canSubmit: boolean;
  guard: TurnSubmitGuard;
  threadId: string;
  workspacePath: string | null;
  workspaceId: string | null;
  worktreePath: string | null;
  execution: TurnExecutionSettings;
  getEditorHandle?: () => ComposerEditorHandle | null;
  pendingRecoveryTurnId: string | null;
  onSubmittingChange: (submitting: boolean) => void;
  onDismissRecovery: (turnId: string) => void;
  invalidReferencesMessage: (count: number) => string;
  formatToastMessage: (errorMessage: string) => string;
  copyActionLabel: string;
  formatAttachmentsLabel?: (names: string) => string;
  fallbackError: string;
}

export interface SubmitDirectFollowupTurnParams
  extends BaseThreadTurnSubmissionParams {
  promptText: string;
  references?: readonly WorkspaceReference[];
  extras?: DirectPromptSendExtras;
}

export interface SubmitThreadComposerTurnParams
  extends BaseThreadTurnSubmissionParams {
  readReadyAttachments: () => TurnAttachmentMeta[];
  onClearSubmittedAttachments: () => void;
  onCompact: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean>;
  parseCompactCommand: (
    text: string,
  ) => { customInstructions: string | null } | null;
}

export interface FailedSubmissionPayload {
  prompt: string;
  richDraft: ComposerRichDraftPayload | null;
  references: readonly WorkspaceReference[];
  skills?: readonly SkillReference[];
  attachments: readonly ComposerAttachmentItem[];
  quotes?: readonly SelectionQuoteItem[];
}

export interface RecoverFailedSubmissionParams {
  threadId: string;
  errorMessage: string;
  toastMessage: string;
  copyActionLabel: string;
  formatAttachmentsLabel?: (names: string) => string;
  payload: FailedSubmissionPayload;
  getEditorHandle?: () => ComposerEditorHandle | null;
  copyText?: (text: string) => Promise<void> | void;
}

export type RecoverFailedSubmissionResult =
  { action: "restored" } | { action: "toasted"; copyText: string };

// Writes text to the system clipboard when available in the desktop/browser runtime.
async function defaultCopyText(text: string): Promise<void> {
  await writeClipboardText(text);
}

// Checks whether two attachment arrays contain the exact same ordered attachment identifiers.
function sameAttachmentIds(
  left: readonly ComposerAttachmentItem[],
  right: readonly ComposerAttachmentItem[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item.id === right[index]?.id);
}

// Builds a rich-draft payload preserving structured references and skills even when Lexical JSON is absent.
export function buildComposerRichDraftFallback(
  richDraft: ComposerRichDraftPayload | null | undefined,
  references: readonly WorkspaceReference[] = [],
  skills: readonly SkillReference[] = [],
): ComposerRichDraftPayload | null {
  if (richDraft) {
    if (
      skills.length > 0 &&
      !(richDraft.skills && richDraft.skills.length > 0)
    ) {
      return { ...richDraft, skills: [...skills] };
    }
    return richDraft;
  }
  if (references.length > 0 || skills.length > 0) {
    return {
      editorStateJson: "",
      references: [...references],
      ...(skills.length > 0 ? { skills: [...skills] } : {}),
    };
  }
  return null;
}

// Formats a failed submission's prompt, missing reference links, and attachment names for clipboard recovery.
export function formatFailedSubmissionCopyText(
  payload: FailedSubmissionPayload,
  formatAttachmentsLabel: (names: string) => string = (names) =>
    `[Attachments: ${names}]`,
): string {
  const parts: string[] = [];
  const trimmedPrompt = payload.prompt.trim();
  if (trimmedPrompt.length > 0) {
    parts.push(trimmedPrompt);
  }
  const missingRefLinks = payload.references
    .map((ref) => buildWorkspaceReferenceMarkdown(ref))
    .filter((link) => !trimmedPrompt.includes(link));
  if (missingRefLinks.length > 0) {
    parts.push(missingRefLinks.join(" "));
  }
  if (payload.attachments.length > 0) {
    const names = payload.attachments.map((item) => item.fileName).join(", ");
    parts.push(formatAttachmentsLabel(names));
  }
  return parts.join("\n\n");
}

// Checks whether a submission payload lacks visible text, references, skills, attachments, and selection quotes.
export function isSubmissionPayloadEmpty(payload: {
  text: string;
  references?: readonly WorkspaceReference[];
  skills?: readonly SkillReference[];
  attachments?: readonly unknown[];
  quotes?: readonly unknown[];
}): boolean {
  return (
    payload.text.trim().length === 0 &&
    (payload.references?.length ?? 0) === 0 &&
    (payload.skills?.length ?? 0) === 0 &&
    (payload.attachments?.length ?? 0) === 0 &&
    (payload.quotes?.length ?? 0) === 0
  );
}

// Checks whether the active composer has no user text, references, skills, staged attachments, or quotes.
export function isComposerDraftEmpty(
  snapshot: {
    prompt: string;
    references: readonly WorkspaceReference[];
    skills?: readonly SkillReference[];
  },
  attachments: readonly ComposerAttachmentItem[],
  quoteCount = 0,
): boolean {
  return (
    isSubmissionPayloadEmpty({
      text: snapshot.prompt,
      references: snapshot.references,
      skills: snapshot.skills,
      attachments,
    }) && quoteCount === 0
  );
}

// Restores a failed turn payload into an empty composer or preserves the user's new draft with a persistent copy toast.
export function recoverFailedTurnSubmission(
  params: RecoverFailedSubmissionParams,
): RecoverFailedSubmissionResult {
  const {
    threadId,
    errorMessage,
    toastMessage,
    copyActionLabel,
    formatAttachmentsLabel,
    payload,
    getEditorHandle,
    copyText = defaultCopyText,
  } = params;
  const liveEditorHandle = getEditorHandle?.() ?? null;
  const drafts = useDraftStore.getState();
  const currentSnapshot = readComposerSubmissionSnapshot({
    editorHandle: liveEditorHandle,
    fallbackText: drafts.threadDrafts[threadId] ?? "",
    fallbackRichDraft: drafts.threadRichDrafts[threadId] ?? null,
  });
  const currentAttachments =
    useComposerAttachmentStore.getState().scopes[threadId] ?? [];
  const currentQuotes =
    useSelectionQuoteStore.getState().quotesByScope[threadId] ?? [];

  const empty = isComposerDraftEmpty(
    currentSnapshot,
    currentAttachments,
    currentQuotes.length,
  );
  const matchesFailed =
    currentSnapshot.prompt.trim() === payload.prompt.trim() &&
    sameAttachmentIds(currentAttachments, payload.attachments);

  if (empty || matchesFailed) {
    if (empty) {
      const skills = payload.skills ?? payload.richDraft?.skills ?? [];
      const loaded =
        liveEditorHandle?.loadDraft({
          text: payload.prompt,
          richDraft: payload.richDraft,
          references: payload.references,
          skills,
        }) ?? null;
      const nextRichDraft = loaded
        ? {
            editorStateJson: loaded.editorStateJson,
            references: loaded.references,
            ...(loaded.skills.length > 0 ? { skills: loaded.skills } : {}),
          }
        : buildComposerRichDraftFallback(
            payload.richDraft,
            payload.references,
            skills,
          );
      drafts.setThreadDraft(threadId, payload.prompt, nextRichDraft);
      if (payload.quotes && payload.quotes.length > 0) {
        useSelectionQuoteStore
          .getState()
          .replaceQuotes(threadId, payload.quotes);
      }
    }
    if (payload.attachments.length > 0) {
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(threadId, payload.attachments);
    }
    drafts.setThreadSendError(threadId, errorMessage);
    return { action: "restored" };
  }

  const fullCopyText = formatFailedSubmissionCopyText(
    payload,
    formatAttachmentsLabel,
  );
  appToast.error(toastMessage, {
    timeout: TOAST_PERSISTENT_TIMEOUT_MS,
    action: {
      label: copyActionLabel,
      onClick: () => {
        void copyText(fullCopyText);
      },
    },
  });
  return { action: "toasted", copyText: fullCopyText };
}

// Dispatches a queued follow-up turn through the unified submit pipeline with lossless failure recovery.
export async function submitDirectFollowupTurn(
  params: SubmitDirectFollowupTurnParams,
): Promise<DirectPromptSendOutcome> {
  const trimmed = params.promptText.trim();
  const references = [...(params.references ?? [])];
  const skills = [...(params.extras?.richDraft?.skills ?? [])];
  const attachments = [...(params.extras?.attachments ?? [])];
  const quotes = [...(params.extras?.quotes ?? [])];
  if (
    isSubmissionPayloadEmpty({
      text: trimmed,
      references,
      skills,
      attachments,
      quotes,
    })
  ) {
    return { status: "blocked" };
  }
  const drafts = useDraftStore.getState();
  const result = await submitComposerTurn({
    canSubmit: params.canSubmit,
    guard: params.guard,
    workspacePath: params.workspacePath,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    explicitQuotes: quotes,
    execution: params.execution,
    readSnapshot: () => ({
      prompt: trimmed,
      richDraft: params.extras?.richDraft ?? null,
      references,
      skills,
    }),
    readReadyAttachments: () => toTurnAttachmentMetas(attachments),
    applyReferenceValidations: () => 0,
    resolveTargetThreadId: async () => params.threadId,
    onSubmittingChange: params.onSubmittingChange,
    onBeforeSend: () => drafts.setThreadSendError(params.threadId, null),
    onSuccess: () => {
      if (params.pendingRecoveryTurnId) {
        params.onDismissRecovery(params.pendingRecoveryTurnId);
      }
    },
    onInvalidReferences: (invalidCount) => {
      drafts.setThreadSendError(
        params.threadId,
        params.invalidReferencesMessage(invalidCount),
      );
    },
    onFailure: (message) => {
      recoverFailedTurnSubmission({
        threadId: params.threadId,
        errorMessage: message,
        toastMessage: params.formatToastMessage(message),
        copyActionLabel: params.copyActionLabel,
        formatAttachmentsLabel: params.formatAttachmentsLabel,
        getEditorHandle: params.getEditorHandle,
        payload: {
          prompt: trimmed,
          richDraft: params.extras?.richDraft ?? null,
          references,
          skills,
          attachments,
          quotes,
        },
      });
    },
    fallbackError: params.fallbackError,
  });

  if (result.status === "sent") return { status: "sent" };
  if (result.status === "invalid_references") {
    return {
      status: "invalid_references",
      invalidCount: result.invalidCount,
      validations: result.validations,
    };
  }
  if (result.status === "failed") {
    return { status: "failed", message: result.message };
  }
  return { status: "blocked" };
}

// Intercepts `/compact` or submits the active thread composer draft with lossless failure rollback.
export async function submitThreadComposerTurn(
  params: SubmitThreadComposerTurnParams,
): Promise<void> {
  const drafts = useDraftStore.getState();
  const submittedSnapshot = readComposerSubmissionSnapshot({
    editorHandle: params.getEditorHandle?.() ?? null,
    fallbackText: drafts.threadDrafts[params.threadId] ?? "",
    fallbackRichDraft: drafts.threadRichDrafts[params.threadId] ?? null,
  });
  const parsedCompact = params.parseCompactCommand(submittedSnapshot.prompt);
  if (parsedCompact !== null) {
    await params.onCompact(parsedCompact.customInstructions, {
      fromSlash: true,
    });
    return;
  }
  const submittedAttachments = [
    ...(useComposerAttachmentStore.getState().scopes[params.threadId] ?? []),
  ];

  await submitComposerTurn({
    canSubmit: params.canSubmit,
    guard: params.guard,
    workspacePath: params.workspacePath,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    quoteScopeId: params.threadId,
    execution: params.execution,
    readSnapshot: () => submittedSnapshot,
    readReadyAttachments: params.readReadyAttachments,
    applyReferenceValidations: (validations) =>
      params.getEditorHandle?.()?.applyReferenceValidations(validations) ?? 0,
    resolveTargetThreadId: async () => params.threadId,
    onSubmittingChange: params.onSubmittingChange,
    onBeforeSend: () => drafts.setThreadSendError(params.threadId, null),
    onSuccess: (_sentThreadId, hasAttachments) => {
      drafts.setThreadDraft(params.threadId, "", null);
      params.getEditorHandle?.()?.clear();
      if (hasAttachments) {
        params.onClearSubmittedAttachments();
      }
      if (params.pendingRecoveryTurnId) {
        params.onDismissRecovery(params.pendingRecoveryTurnId);
      }
    },
    onInvalidReferences: (invalidCount) => {
      drafts.setThreadSendError(
        params.threadId,
        params.invalidReferencesMessage(invalidCount),
      );
    },
    onFailure: (message) => {
      recoverFailedTurnSubmission({
        threadId: params.threadId,
        errorMessage: message,
        toastMessage: params.formatToastMessage(message),
        copyActionLabel: params.copyActionLabel,
        formatAttachmentsLabel: params.formatAttachmentsLabel,
        getEditorHandle: params.getEditorHandle,
        payload: {
          prompt: submittedSnapshot.prompt,
          richDraft: submittedSnapshot.richDraft,
          references: submittedSnapshot.references,
          skills: submittedSnapshot.skills,
          attachments: submittedAttachments,
        },
      });
    },
    fallbackError: params.fallbackError,
  });
}
