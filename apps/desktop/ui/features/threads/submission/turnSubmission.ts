/**
 * Headless turn submission pipeline unifying Home first-turn creation, Thread composer submission,
 * failed-turn retry, and post-restart recovery continuation behind one React-free interface.
 * Centralizes pre-validation re-entrancy locking, `@` reference validation, live-tail re-attachment,
 * failure handoff from Home to Thread, and post-success provider execution-default persistence (ADR 0006).
 */

import type {
  PermissionMode,
  SkillReference,
  TurnAttachmentMeta,
  TurnInput,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { regenerateTurn, sendTurn } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import {
  homeAttachmentScope,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import { annotateReferencesBeforeSubmit } from "@/features/threads/composer-editor/annotateReferencesBeforeSubmit";
import type {
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import i18n, { extractErrorMessage } from "@/i18n";
import {
  parsePromptSelectionQuotes,
  type SelectionQuoteItem,
  serializePromptWithQuotes,
} from "@/lib/selection-quotes";
import { deduplicateSkillReferences } from "@/lib/skillUtils";
import {
  appToast,
  clampGlobalSeedPermissionMode,
  homeQuoteScope,
  useDraftStore,
  useSelectionQuoteStore,
  useSettingsStore,
} from "@/state";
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
  skills?: SkillReference[];
  richDraft: ComposerRichDraftPayload | null;
}

export interface HandoffFailedHomeSubmissionParams {
  threadId: string;
  workspaceId?: string | null;
  submission: PreparedSubmission;
  richDraft: ComposerRichDraftPayload | null;
  hasAttachments: boolean;
  errorMessage: string;
}

export type SubmitComposerTurnResult =
  | { status: "blocked" }
  | { status: "empty" }
  | { status: "in_flight" }
  | { status: "thread_not_created" }
  | { status: "sent"; threadId: string }
  | { status: "failed"; message: string };

export interface SubmitComposerTurnParams {
  canSubmit: boolean;
  guard: TurnSubmitGuard;
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  quoteScopeId?: string | null;
  resolveActiveQuoteScopeId?: (resolvedThreadId: string) => string | null;
  persistExecutionDefaults?: boolean;
  explicitQuotes?: readonly SelectionQuoteItem[];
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
}

export interface SubmitRetryTurnParams {
  canRetry: boolean;
  guard: TurnSubmitGuard;
  threadId: string;
  failedTurnId: string;
  execution: TurnExecutionSettings;
  pendingRecoveryTurnId: string | null;
  onSubmittingChange: (submitting: boolean) => void;
  onBeforeSend: () => void;
  onLatchRetriedTurn: (failedTurnId: string) => void;
  onDismissRecovery: (turnId: string) => void;
  onFailure: (message: string) => void;
  fallbackError: string;
  persistExecutionDefaults?: boolean;
}

export interface SubmitRegenerateTurnParams {
  canRegenerate: boolean;
  guard: TurnSubmitGuard;
  threadId: string;
  sourceTurnId: string;
  execution: TurnExecutionSettings;
  pendingRecoveryTurnId: string | null;
  onSubmittingChange: (submitting: boolean) => void;
  onBeforeSend: () => void;
  onDismissRecovery: (turnId: string) => void;
  onFailure: (message: string) => void;
  fallbackError: string;
  persistExecutionDefaults?: boolean;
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
  persistExecutionDefaults?: boolean;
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
  const skills: SkillReference[] = deduplicateSkillReferences(
    liveSnapshot?.skills ?? params.fallbackRichDraft?.skills ?? [],
  );
  const richDraft: ComposerRichDraftPayload | null = liveSnapshot
    ? {
        editorStateJson: liveSnapshot.editorStateJson,
        references: liveSnapshot.references,
        ...(skills.length > 0 ? { skills } : {}),
      }
    : params.fallbackRichDraft;
  return { prompt, references, skills, richDraft };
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
      lastPermissionMode: clampGlobalSeedPermissionMode(
        execution.permissionMode,
      ),
      lastModelId: execution.modelId,
      lastReasoningEffort: execution.reasoningEffort,
    });
}

// Transfers a failed HomeView first-turn submission to the newly created thread's stores for idempotent retry.
export function handoffFailedHomeSubmission({
  threadId,
  workspaceId,
  submission,
  richDraft,
  hasAttachments,
  errorMessage,
}: HandoffFailedHomeSubmissionParams): void {
  if (hasAttachments) {
    useComposerAttachmentStore
      .getState()
      .handoffScope(homeAttachmentScope(workspaceId), threadId);
  }
  useSelectionQuoteStore
    .getState()
    .moveQuotes(homeQuoteScope(workspaceId), threadId);
  if (submission.turnId) {
    threadSubmitRegistry.seedPending(
      threadId,
      submission.prompt,
      submission.turnId,
    );
  }
  const { visiblePrompt } = parsePromptSelectionQuotes(submission.prompt);
  const drafts = useDraftStore.getState();
  drafts.setThreadDraft(threadId, visiblePrompt, richDraft);
  drafts.setThreadSendError(threadId, errorMessage || null);
}

// Re-attaches to the live history tail before sending a turn so new output streams visibly.
async function sendTurnOnLatestTail(params: {
  threadId: string;
  turnId: string;
  input: TurnInput;
}): Promise<void> {
  await ensureLatestHistoryTail(params.threadId);
  await sendTurn(params);
}

// Checks structured `@` references for non-blocking pill cues and always returns normalized originals.
async function validateSubmissionReferences(
  params: SubmitComposerTurnParams,
  references: WorkspaceReference[],
): Promise<WorkspaceReference[]> {
  if (references.length === 0) return [];
  const validation = await annotateReferencesBeforeSubmit({
    workspaceId: params.workspaceId ?? null,
    worktreePath: params.worktreePath ?? null,
    references,
    applyValidations: params.applyReferenceValidations,
  });
  return validation.references;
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

// Resolves explicit or store-backed selection quotes for a composer submission.
function resolveSubmissionQuotes(
  params: Pick<SubmitComposerTurnParams, "explicitQuotes" | "quoteScopeId">,
): readonly SelectionQuoteItem[] {
  if (params.explicitQuotes) return params.explicitQuotes;
  if (!params.quoteScopeId) return [];
  return (
    useSelectionQuoteStore.getState().quotesByScope[params.quoteScopeId] ?? []
  );
}

// Executes the unified composer submission pipeline shared by HomeView first-turn and ThreadView sends.
export async function submitComposerTurn(
  params: SubmitComposerTurnParams,
): Promise<SubmitComposerTurnResult> {
  if (!params.canSubmit) return { status: "blocked" };

  const snapshot = params.readSnapshot();
  const attachments = params.readReadyAttachments();
  const hasAttachments = attachments.length > 0;
  const initialQuotes = resolveSubmissionQuotes(params);
  const skills = deduplicateSkillReferences(snapshot.skills ?? []);
  if (
    snapshot.prompt.trim().length === 0 &&
    snapshot.references.length === 0 &&
    skills.length === 0 &&
    !hasAttachments &&
    initialQuotes.length === 0
  ) {
    return { status: "empty" };
  }

  // Acquire the preparation lock BEFORE any async validation or thread creation so rapid double-Enter cannot race.
  if (!params.guard.tryEnterPreparation()) {
    return { status: "in_flight" };
  }

  params.onSubmittingChange(true);
  try {
    const references = await validateSubmissionReferences(
      params,
      snapshot.references,
    );

    const threadId = await params.resolveTargetThreadId();
    if (!threadId) return { status: "thread_not_created" };

    const activeQuoteScopeId = params.resolveActiveQuoteScopeId
      ? params.resolveActiveQuoteScopeId(threadId)
      : (params.quoteScopeId ?? null);
    const pendingQuotes = resolveSubmissionQuotes({
      explicitQuotes: params.explicitQuotes,
      quoteScopeId: activeQuoteScopeId,
    });
    const wirePrompt = serializePromptWithQuotes(
      snapshot.prompt,
      pendingQuotes,
    );

    let failureMessage: string | null = null;
    const sent = await dispatchIdempotentTurn({
      guard: params.guard,
      threadId,
      readDraft: () => wirePrompt,
      allowEmptyPrompt:
        hasAttachments ||
        references.length > 0 ||
        skills.length > 0 ||
        pendingQuotes.length > 0,
      fromPreparation: true,
      send: (sendParams) =>
        sendTurnOnLatestTail({
          threadId: sendParams.threadId,
          turnId: sendParams.turnId,
          input: {
            prompt: sendParams.prompt,
            attachments,
            references,
            skills,
            permissionMode: params.execution.permissionMode,
            modelId: params.execution.modelId,
            reasoningEffort: params.execution.reasoningEffort,
          },
        }),
      onSubmittingChange: () => {},
      onBeforeSend: () => params.onBeforeSend(threadId),
      onSuccess: () => {
        if (
          !params.explicitQuotes &&
          activeQuoteScopeId &&
          pendingQuotes.length > 0
        ) {
          useSelectionQuoteStore.getState().clearQuotes(activeQuoteScopeId);
        }
        params.onSuccess(threadId, hasAttachments);
        if (params.persistExecutionDefaults !== false) {
          void persistTurnExecutionDefaults(params.execution);
        }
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

// Replays a settled standard turn through the backend single-source clone path and reports skipped attachments.
async function replayStandardTurn(params: {
  threadId: string;
  sourceTurnId: string;
  execution: TurnExecutionSettings;
}): Promise<void> {
  await ensureLatestHistoryTail(params.threadId);
  const result = await regenerateTurn({
    threadId: params.threadId,
    input: {
      sourceTurnId: params.sourceTurnId,
      permissionMode: params.execution.permissionMode,
      modelId: params.execution.modelId,
      reasoningEffort: params.execution.reasoningEffort,
    },
  });
  if (result.skippedAttachmentCount > 0) {
    appToast.info(
      i18n.t("thread.replaySkippedAttachmentsNotice", {
        count: result.skippedAttachmentCount,
      }),
    );
  }
}

// Retries a failed turn via the backend replay path so persisted attachments, references, and skills are preserved.
export async function submitRetryTurn(
  params: SubmitRetryTurnParams,
): Promise<boolean> {
  if (!params.canRetry) return false;
  if (!params.guard.tryEnterPreparation()) return false;

  params.onSubmittingChange(true);
  params.onBeforeSend();
  try {
    await replayStandardTurn({
      threadId: params.threadId,
      sourceTurnId: params.failedTurnId,
      execution: params.execution,
    });
    // Latch the retried turnId BEFORE unlocking submitGuard so rapid clicks before turnAdded cannot fire a duplicate turn.
    params.onLatchRetriedTurn(params.failedTurnId);
    if (params.persistExecutionDefaults !== false) {
      void persistTurnExecutionDefaults(params.execution);
    }
    if (params.pendingRecoveryTurnId) {
      params.onDismissRecovery(params.pendingRecoveryTurnId);
    }
    return true;
  } catch (error) {
    params.onFailure(extractErrorMessage(error) || params.fallbackError);
    return false;
  } finally {
    params.guard.leavePreparation();
    params.onSubmittingChange(false);
  }
}

// Regenerates the latest settled standard turn using current composer execution settings.
export async function submitRegenerateTurn(
  params: SubmitRegenerateTurnParams,
): Promise<boolean> {
  if (!params.canRegenerate) return false;
  if (!params.guard.tryEnterPreparation()) return false;

  params.onSubmittingChange(true);
  params.onBeforeSend();
  try {
    await replayStandardTurn({
      threadId: params.threadId,
      sourceTurnId: params.sourceTurnId,
      execution: params.execution,
    });
    if (params.persistExecutionDefaults !== false) {
      void persistTurnExecutionDefaults(params.execution);
    }
    if (params.pendingRecoveryTurnId) {
      params.onDismissRecovery(params.pendingRecoveryTurnId);
    }
    return true;
  } catch (error) {
    params.onFailure(extractErrorMessage(error) || params.fallbackError);
    return false;
  } finally {
    params.guard.leavePreparation();
    params.onSubmittingChange(false);
  }
}

// Explicitly resumes an interrupted thread after user confirmation via the recovery banner, locked on TurnSubmitGuard.
export async function submitRecoveryContinuation(
  params: SubmitRecoveryContinuationParams,
): Promise<boolean> {
  if (!params.canConfirm || !params.pendingRecovery) return false;
  // Acquire synchronous per-thread lock so same-frame double-clicks or Enter cannot fire two continuation turns.
  if (!params.guard.tryEnterPreparation()) return false;

  params.onConfirmingChange(true);
  params.onBeforeSend();
  try {
    if (params.pendingRecovery.wasNeverStarted) {
      await replayStandardTurn({
        threadId: params.threadId,
        sourceTurnId: params.pendingRecovery.turnId,
        execution: params.execution,
      });
    } else {
      await sendTurnOnLatestTail({
        threadId: params.threadId,
        turnId: crypto.randomUUID(),
        input: {
          prompt: params.pendingRecovery.resumePrompt,
          attachments: [],
          references: [],
          skills: [],
          permissionMode: params.execution.permissionMode,
          modelId: params.execution.modelId,
          reasoningEffort: params.execution.reasoningEffort,
        },
      });
    }
    if (params.persistExecutionDefaults !== false) {
      void persistTurnExecutionDefaults(params.execution);
    }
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
