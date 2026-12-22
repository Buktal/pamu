/**
 * Headless turn submission pipeline unifying Home first-turn creation, Thread composer submission,
 * failed-turn retry, and post-restart recovery continuation behind one React-free interface.
 * Centralizes pre-validation re-entrancy locking, `@` reference validation, live-tail re-attachment,
 * failure handoff from Home to Thread, and post-success provider execution-default persistence (ADR 0006).
 */

import type {
  PermissionMode,
  TurnAttachmentMeta,
  TurnInput,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { sendTurn } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import { validateReferencesBeforeSubmit } from "@/features/threads/composer-editor/validateReferencesBeforeSubmit";
import type {
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import { extractErrorMessage } from "@/i18n";
import { useDraftStore, useSettingsStore } from "@/state";
import type { ThreadRecoveryBannerModel } from "./recoveryModel";
import {
  dispatchIdempotentTurn,
  type PreparedSubmission,
  type TurnSubmitGuard,
  threadSubmitRegistry,
} from "./turnSubmitGuard";

export interface TurnExecutionSettings {
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
}

export interface ComposerSubmissionSnapshot {
  prompt: string;
  references: WorkspaceReference[];
  richDraft: ComposerRichDraftPayload | null;
}

export interface HandoffFailedHomeSubmissionParams {
  threadId: string;
  submission: PreparedSubmission;
  richDraft: ComposerRichDraftPayload | null;
  hasAttachments: boolean;
  errorMessage: string;
}

export interface TurnSubmissionTransport {
  sendTurn: (params: {
    threadId: string;
    turnId: string;
    input: TurnInput;
  }) => Promise<void>;
  ensureLatestHistoryTail: (threadId: string) => Promise<void>;
  validateReferences: typeof validateReferencesBeforeSubmit;
  persistExecutionDefaults: (execution: TurnExecutionSettings) => Promise<void>;
  createTurnId: () => string;
}

export type SubmitComposerTurnResult =
  | { status: "blocked" }
  | { status: "empty" }
  | { status: "in_flight" }
  | {
      status: "invalid_references";
      invalidCount: number;
      validations: WorkspaceReferenceValidation[];
    }
  | { status: "thread_not_created" }
  | { status: "sent"; threadId: string }
  | { status: "failed"; message: string };

export interface SubmitComposerTurnParams {
  canSubmit: boolean;
  guard: TurnSubmitGuard;
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  execution: TurnExecutionSettings;
  readSnapshot: () => ComposerSubmissionSnapshot;
  readReadyAttachments: () => TurnAttachmentMeta[];
  applyReferenceValidations: (
    validations: readonly WorkspaceReferenceValidation[],
  ) => number;
  resolveTargetThreadId: () => Promise<string | null>;
  onSubmittingChange: (submitting: boolean) => void;
  onBeforeSend: (threadId: string) => void;
  onSuccess: (threadId: string, hasAttachments: boolean) => void;
  onInvalidReferences: (
    invalidCount: number,
    validations: readonly WorkspaceReferenceValidation[],
  ) => void;
  onFailure: (
    message: string,
    context: {
      threadId: string | null;
      submission: PreparedSubmission | null;
      richDraft: ComposerRichDraftPayload | null;
      hasAttachments: boolean;
    },
  ) => void;
  onAfterSuccess?: (threadId: string) => Promise<void> | void;
  fallbackError: string;
  transport?: Partial<TurnSubmissionTransport>;
}

export interface SubmitRetryTurnParams {
  canRetry: boolean;
  guard: TurnSubmitGuard;
  threadId: string;
  failedTurnId: string;
  failedPrompt: string;
  execution: TurnExecutionSettings;
  pendingRecoveryTurnId: string | null;
  onSubmittingChange: (submitting: boolean) => void;
  onBeforeSend: () => void;
  onLatchRetriedTurn: (failedTurnId: string) => void;
  onDismissRecovery: (turnId: string) => void;
  onFailure: (message: string) => void;
  fallbackError: string;
  transport?: Partial<TurnSubmissionTransport>;
}

export interface SubmitRecoveryContinuationParams {
  canConfirm: boolean;
  guard: TurnSubmitGuard;
  threadId: string;
  pendingRecovery: ThreadRecoveryBannerModel | null;
  execution: TurnExecutionSettings;
  onConfirmingChange: (confirming: boolean) => void;
  onBeforeSend: () => void;
  onDismissRecovery: (turnId: string) => void;
  onFailure: (message: string) => void;
  fallbackError: string;
  transport?: Partial<TurnSubmissionTransport>;
}

// Reads a consistent prompt, reference list, and rich draft payload from a live Lexical handle with store fallbacks.
export function readComposerSubmissionSnapshot(params: {
  editorHandle?: ComposerEditorHandle | null;
  fallbackText: string;
  fallbackRichDraft: ComposerRichDraftPayload | null;
}): ComposerSubmissionSnapshot {
  const liveSnapshot = params.editorHandle?.getSnapshot();
  const prompt = liveSnapshot?.text ?? params.fallbackText;
  const references: WorkspaceReference[] =
    liveSnapshot?.references ?? params.fallbackRichDraft?.references ?? [];
  const richDraft: ComposerRichDraftPayload | null = liveSnapshot
    ? {
        editorStateJson: liveSnapshot.editorStateJson,
        references: liveSnapshot.references,
      }
    : params.fallbackRichDraft;
  return { prompt, references, richDraft };
}

// Re-attaches the live history tail when the active thread is anchored on an older history window.
export async function ensureLatestHistoryTail(threadId: string): Promise<void> {
  if (threadProjectionStore.getState().projections[threadId]?.hasNewerHistory) {
    await threadProjectionStore.getState().jumpToLatestHistory(threadId);
  }
}

// Persists provider execution defaults onto the bound instance after a confirmed turn submission (ADR 0006).
export async function persistTurnExecutionDefaults(
  execution: TurnExecutionSettings,
): Promise<void> {
  await useSettingsStore
    .getState()
    .setProviderExecutionDefaults(execution.instanceId, {
      lastPermissionMode: execution.permissionMode,
      lastModelId: execution.modelId,
      lastReasoningEffort: execution.reasoningEffort,
    });
}

// Transfers a failed HomeView first-turn submission to the newly created thread's stores for idempotent retry.
export function handoffFailedHomeSubmission({
  threadId,
  submission,
  richDraft,
  hasAttachments,
  errorMessage,
}: HandoffFailedHomeSubmissionParams): void {
  if (hasAttachments) {
    useComposerAttachmentStore
      .getState()
      .handoffScope(HOME_ATTACHMENT_SCOPE, threadId);
  }
  threadSubmitRegistry.seedPending(
    threadId,
    submission.prompt,
    submission.turnId,
  );
  const drafts = useDraftStore.getState();
  drafts.setThreadDraft(threadId, submission.prompt, richDraft);
  drafts.setThreadSendError(threadId, errorMessage);
}

// Resolves production defaults with optional per-call test overrides for headless transport seams.
function resolveTransport(
  overrides?: Partial<TurnSubmissionTransport>,
): TurnSubmissionTransport {
  return {
    sendTurn: overrides?.sendTurn ?? sendTurn,
    ensureLatestHistoryTail:
      overrides?.ensureLatestHistoryTail ?? ensureLatestHistoryTail,
    validateReferences:
      overrides?.validateReferences ?? validateReferencesBeforeSubmit,
    persistExecutionDefaults:
      overrides?.persistExecutionDefaults ?? persistTurnExecutionDefaults,
    createTurnId: overrides?.createTurnId ?? (() => crypto.randomUUID()),
  };
}

// Re-attaches to the live history tail before sending a turn so new output streams visibly.
async function sendTurnOnLatestTail(
  transport: TurnSubmissionTransport,
  params: {
    threadId: string;
    turnId: string;
    input: TurnInput;
  },
): Promise<void> {
  await transport.ensureLatestHistoryTail(params.threadId);
  await transport.sendTurn(params);
}

// Validates structured `@` workspace references when present, notifying the caller on invalid items.
async function validateSubmissionReferences(
  transport: TurnSubmissionTransport,
  params: SubmitComposerTurnParams,
  references: WorkspaceReference[],
): Promise<
  | { ok: true; references: WorkspaceReference[] }
  | {
      ok: false;
      invalidCount: number;
      validations: WorkspaceReferenceValidation[];
    }
> {
  if (references.length === 0) return { ok: true, references: [] };
  const validation = await transport.validateReferences({
    workspaceId: params.workspaceId ?? null,
    worktreePath: params.worktreePath ?? null,
    references,
    applyValidations: params.applyReferenceValidations,
  });
  if (!validation.ok) {
    params.onInvalidReferences(validation.invalidCount, validation.validations);
    return {
      ok: false,
      invalidCount: validation.invalidCount,
      validations: validation.validations,
    };
  }
  return { ok: true, references: validation.references };
}

// Runs optional post-send refresh without letting refresh failures misreport an already-dispatched turn.
async function runPostSendRefresh(
  onAfterSuccess: SubmitComposerTurnParams["onAfterSuccess"],
  threadId: string,
): Promise<void> {
  try {
    await onAfterSuccess?.(threadId);
  } catch {
    // Non-fatal post-send refresh error; turn dispatch already succeeded.
  }
}

// Executes the unified composer submission pipeline shared by HomeView first-turn and ThreadView sends.
export async function submitComposerTurn(
  params: SubmitComposerTurnParams,
): Promise<SubmitComposerTurnResult> {
  if (!params.canSubmit) return { status: "blocked" };

  const snapshot = params.readSnapshot();
  const attachments = params.readReadyAttachments();
  const hasAttachments = attachments.length > 0;
  if (
    snapshot.prompt.trim().length === 0 &&
    snapshot.references.length === 0 &&
    !hasAttachments
  ) {
    return { status: "empty" };
  }

  // Acquire the preparation lock BEFORE any async validation or thread creation so rapid double-Enter cannot race.
  if (!params.guard.tryEnterPreparation()) {
    return { status: "in_flight" };
  }

  const transport = resolveTransport(params.transport);
  params.onSubmittingChange(true);
  try {
    const validated = await validateSubmissionReferences(
      transport,
      params,
      snapshot.references,
    );
    if (!validated.ok) {
      return {
        status: "invalid_references",
        invalidCount: validated.invalidCount,
        validations: validated.validations,
      };
    }

    const threadId = await params.resolveTargetThreadId();
    if (!threadId) return { status: "thread_not_created" };

    let failureMessage: string | null = null;
    const sent = await dispatchIdempotentTurn({
      guard: params.guard,
      threadId,
      readDraft: () => snapshot.prompt,
      allowEmptyPrompt: hasAttachments || validated.references.length > 0,
      fromPreparation: true,
      send: (sendParams) =>
        sendTurnOnLatestTail(transport, {
          threadId: sendParams.threadId,
          turnId: sendParams.turnId,
          input: {
            prompt: sendParams.prompt,
            attachments,
            references: validated.references,
            permissionMode: params.execution.permissionMode,
            modelId: params.execution.modelId,
            reasoningEffort: params.execution.reasoningEffort,
          },
        }),
      onSubmittingChange: () => {},
      onBeforeSend: () => params.onBeforeSend(threadId),
      onSuccess: () => {
        params.onSuccess(threadId, hasAttachments);
        void transport.persistExecutionDefaults(params.execution);
      },
      onFailure: (message, submission) => {
        failureMessage = message;
        params.onFailure(message, {
          threadId,
          submission,
          richDraft: snapshot.richDraft,
          hasAttachments,
        });
      },
      fallbackError: params.fallbackError,
    });

    if (sent) {
      await runPostSendRefresh(params.onAfterSuccess, threadId);
      return { status: "sent", threadId };
    }
    return {
      status: "failed",
      message: failureMessage ?? params.fallbackError,
    };
  } catch (error) {
    const message = extractErrorMessage(error) || params.fallbackError;
    params.onFailure(message, {
      threadId: null,
      submission: null,
      richDraft: snapshot.richDraft,
      hasAttachments,
    });
    return { status: "failed", message };
  } finally {
    params.guard.leavePreparation();
    params.onSubmittingChange(false);
  }
}

// Retries a failed turn as a new appended turn under the shared idempotent guard and execution-default contract.
export async function submitRetryTurn(
  params: SubmitRetryTurnParams,
): Promise<boolean> {
  if (!params.canRetry) return false;
  const transport = resolveTransport(params.transport);
  return dispatchIdempotentTurn({
    guard: params.guard,
    threadId: params.threadId,
    readDraft: () => params.failedPrompt,
    send: (sendParams) =>
      sendTurnOnLatestTail(transport, {
        threadId: sendParams.threadId,
        turnId: sendParams.turnId,
        input: {
          prompt: sendParams.prompt,
          attachments: [],
          references: [],
          permissionMode: params.execution.permissionMode,
          modelId: params.execution.modelId,
          reasoningEffort: params.execution.reasoningEffort,
        },
      }),
    onSubmittingChange: params.onSubmittingChange,
    onBeforeSend: params.onBeforeSend,
    onSuccess: () => {
      // Latch the retried turnId BEFORE unlocking submitGuard so rapid clicks before turnAdded cannot fire a duplicate turn.
      params.onLatchRetriedTurn(params.failedTurnId);
      void transport.persistExecutionDefaults(params.execution);
      if (params.pendingRecoveryTurnId) {
        params.onDismissRecovery(params.pendingRecoveryTurnId);
      }
    },
    onFailure: (message) => params.onFailure(message),
    fallbackError: params.fallbackError,
  });
}

// Explicitly resumes an interrupted thread after user confirmation via the recovery banner, locked on TurnSubmitGuard.
export async function submitRecoveryContinuation(
  params: SubmitRecoveryContinuationParams,
): Promise<boolean> {
  if (!params.canConfirm || !params.pendingRecovery) return false;
  // Acquire synchronous per-thread lock so same-frame double-clicks or Enter cannot fire two continuation turns.
  if (!params.guard.tryEnterPreparation()) return false;

  const transport = resolveTransport(params.transport);
  params.onConfirmingChange(true);
  params.onBeforeSend();
  try {
    await sendTurnOnLatestTail(transport, {
      threadId: params.threadId,
      turnId: transport.createTurnId(),
      input: {
        prompt: params.pendingRecovery.resumePrompt,
        attachments: [],
        references: [],
        permissionMode: params.execution.permissionMode,
        modelId: params.execution.modelId,
        reasoningEffort: params.execution.reasoningEffort,
      },
    });
    void transport.persistExecutionDefaults(params.execution);
    params.onDismissRecovery(params.pendingRecovery.turnId);
    return true;
  } catch (error) {
    params.onFailure(extractErrorMessage(error) || params.fallbackError);
    return false;
  } finally {
    params.guard.leavePreparation();
    params.onConfirmingChange(false);
  }
}
