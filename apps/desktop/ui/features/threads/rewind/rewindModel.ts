/**
 * Pure domain helpers for the unified non-destructive rewind workflow:
 * resolving preceding turns, finding cumulative restorable checkpoints,
 * evaluating per-mode availability (including `fork_at_turn` capability gating),
 * and validating dialog submission readiness.
 */

import type {
  CheckpointRestorePreview,
  CheckpointRestoreScope,
  ForkThreadTarget,
  ProviderCapabilities,
  Thread,
  Turn,
  TurnCheckpointSummary,
  Workspace,
} from "@pamu/contracts";
import {
  canSubmitCheckpointRestore,
  isRestorableCheckpointStatus,
} from "@/features/threads/checkpoints/checkpointRestoreModel";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import { getDefaultProviderCapabilities } from "@/lib/providerDescriptors";

export type RewindMode =
  "conversation_and_files" | "conversation_only" | "files_only";

export type RewindEntryPoint = "turn" | "checkpoint";

export type RewindConversationUnavailableReason =
  | "active_turn"
  | "active_compaction"
  | "pending_interaction"
  | "unsupported_provider"
  | "missing_native_session"
  | "missing_provider_instance"
  | "incomplete_preceding_turn";

export type RewindFilesUnavailableReason =
  | "not_git_repo"
  | "no_restorable_checkpoint"
  | "active_turn"
  | "pending_interaction"
  | "restore_in_progress";

export interface RestorableCheckpointTarget {
  turnId: string;
  checkpoint: TurnCheckpointSummary;
}

export interface RewindAvailability {
  isGitRepo: boolean;
  isFirstTurn: boolean;
  precedingTurn: Turn | null;
  restorableCheckpoint: RestorableCheckpointTarget | null;
  conversationAllowed: boolean;
  conversationUnavailableReason: RewindConversationUnavailableReason | null;
  filesAllowed: boolean;
  filesUnavailableReason: RewindFilesUnavailableReason | null;
  conversationAndFilesAllowed: boolean;
  defaultMode: RewindMode;
}

export interface EvaluateRewindAvailabilityParams {
  thread: Thread;
  turns: readonly Turn[];
  targetTurnId: string;
  workspace: Workspace | null;
  executionRoot: string;
  liveCapabilities: ProviderCapabilities | null;
  hasActiveWork: boolean;
  hasActiveCompaction?: boolean;
  hasPendingInteraction?: boolean;
  restoreInProgress?: boolean;
  availableInstanceIds?: ReadonlySet<string>;
  entryPoint?: RewindEntryPoint;
}

// Returns the last standard (non-compaction) turn before `targetTurnId`, or `null` when rewinding to turn 1.
export function findPrecedingStandardTurn(
  turns: readonly Turn[],
  targetTurnId: string,
): Turn | null {
  const targetIndex = turns.findIndex((turn) => turn.id === targetTurnId);
  if (targetIndex <= 0) return null;
  for (let i = targetIndex - 1; i >= 0; i -= 1) {
    const candidate = turns[i];
    if (candidate && candidate.kind !== "compaction") {
      return candidate;
    }
  }
  return null;
}

// Returns whether a checkpoint summary is eligible for cumulative restore in `executionRoot`.
function isRestorableCheckpointForRoot(
  checkpoint: TurnCheckpointSummary | null | undefined,
  normalizedRootKey: string,
): checkpoint is TurnCheckpointSummary {
  if (!checkpoint || !isRestorableCheckpointStatus(checkpoint.status)) {
    return false;
  }
  if (checkpoint.fileCount <= 0) return false;
  if (
    normalizedRootKey &&
    checkpoint.executionRoot &&
    normalizeExecutionRootPathKey(checkpoint.executionRoot) !==
      normalizedRootKey
  ) {
    return false;
  }
  return true;
}

// Finds the earliest restorable checkpoint at or after `targetTurnId` so Q&A turns before file edits still preview cumulative file rollback.
export function findFirstRestorableCheckpointFromTurn(
  turns: readonly Turn[],
  targetTurnId: string,
  executionRoot: string,
): RestorableCheckpointTarget | null {
  const targetIndex = turns.findIndex((turn) => turn.id === targetTurnId);
  if (targetIndex < 0) return null;
  const normalizedRootKey = executionRoot
    ? normalizeExecutionRootPathKey(executionRoot)
    : "";
  for (let i = targetIndex; i < turns.length; i += 1) {
    const turn = turns[i];
    if (
      turn &&
      isRestorableCheckpointForRoot(turn.checkpoint, normalizedRootKey)
    ) {
      return { turnId: turn.id, checkpoint: turn.checkpoint };
    }
  }
  return null;
}

// Reports whether a turn has reached a terminal standard state eligible for historical rewind.
function isTerminalStandardTurn(turn: Turn): boolean {
  return (
    turn.kind !== "compaction" &&
    (turn.status === "completed" ||
      turn.status === "failed" ||
      turn.status === "interrupted")
  );
}

// Evaluates whether conversation rewind is available for the target turn and returns the first blocking reason.
function evaluateConversationAvailability(params: {
  thread: Thread;
  targetTurn: Turn | null;
  precedingTurn: Turn | null;
  liveCapabilities: ProviderCapabilities | null;
  hasActiveWork: boolean;
  hasActiveCompaction: boolean;
  hasPendingInteraction: boolean;
  availableInstanceIds?: ReadonlySet<string>;
}): RewindConversationUnavailableReason | null {
  const {
    thread,
    targetTurn,
    precedingTurn,
    liveCapabilities,
    hasActiveWork,
    hasActiveCompaction,
    hasPendingInteraction,
    availableInstanceIds,
  } = params;
  if (hasActiveCompaction) return "active_compaction";
  if (hasPendingInteraction) return "pending_interaction";
  // Completed historical turns remain rewindable while a later standard turn streams;
  // only non-terminal target turns (or unresolved targets during active work) are blocked.
  if (targetTurn ? !isTerminalStandardTurn(targetTurn) : hasActiveWork) {
    return "active_turn";
  }
  const targetInstanceId =
    (precedingTurn ? precedingTurn.instanceId : targetTurn?.instanceId) ??
    thread.instanceId;
  if (
    (availableInstanceIds &&
      targetInstanceId &&
      !availableInstanceIds.has(targetInstanceId)) ||
    (targetInstanceId === thread.instanceId && thread.instanceDeleted)
  ) {
    return "missing_provider_instance";
  }
  // Turn-1 rewind spawns a clean zero-turn child thread without invoking native session fork.
  if (!precedingTurn) {
    return null;
  }
  const targetProviderId = precedingTurn.provider ?? thread.provider.provider;
  const isLiveCaps =
    liveCapabilities !== null && targetProviderId === thread.provider.provider;
  const effectiveCapabilities = isLiveCaps
    ? liveCapabilities
    : getDefaultProviderCapabilities(targetProviderId);
  if (
    !effectiveCapabilities.forkAtTurn ||
    (!effectiveCapabilities.forkSession &&
      !(effectiveCapabilities.dynamicCapabilities && !isLiveCaps))
  ) {
    return "unsupported_provider";
  }
  if (!thread.nativeSessionId) return "missing_native_session";
  if (!isTerminalStandardTurn(precedingTurn)) {
    return "incomplete_preceding_turn";
  }
  return null;
}

// Evaluates whether workspace file restore is available and returns the first blocking reason.
function evaluateFilesAvailability(params: {
  isGitRepo: boolean;
  restorableCheckpoint: RestorableCheckpointTarget | null;
  hasActiveWork: boolean;
  hasPendingInteraction: boolean;
  restoreInProgress: boolean;
}): RewindFilesUnavailableReason | null {
  if (!params.isGitRepo) return "not_git_repo";
  if (params.hasActiveWork) return "active_turn";
  if (params.hasPendingInteraction) return "pending_interaction";
  if (!params.restorableCheckpoint) return "no_restorable_checkpoint";
  if (params.restoreInProgress) return "restore_in_progress";
  return null;
}

// Computes full availability and default mode for the unified rewind dialog.
export function evaluateRewindAvailability(
  params: EvaluateRewindAvailabilityParams,
): RewindAvailability {
  const isGitRepo = Boolean(params.workspace?.isGitRepo);
  const targetTurn =
    params.turns.find((turn) => turn.id === params.targetTurnId) ?? null;
  const precedingTurn = findPrecedingStandardTurn(
    params.turns,
    params.targetTurnId,
  );
  const isFirstTurn = precedingTurn === null;
  const restorableCheckpoint = findFirstRestorableCheckpointFromTurn(
    params.turns,
    params.targetTurnId,
    params.executionRoot,
  );

  const conversationUnavailableReason = evaluateConversationAvailability({
    thread: params.thread,
    targetTurn,
    precedingTurn,
    liveCapabilities: params.liveCapabilities,
    hasActiveWork: params.hasActiveWork,
    hasActiveCompaction: Boolean(params.hasActiveCompaction),
    hasPendingInteraction: Boolean(params.hasPendingInteraction),
    availableInstanceIds: params.availableInstanceIds,
  });
  const filesUnavailableReason = evaluateFilesAvailability({
    isGitRepo,
    restorableCheckpoint,
    hasActiveWork: params.hasActiveWork,
    hasPendingInteraction: Boolean(params.hasPendingInteraction),
    restoreInProgress: Boolean(params.restoreInProgress),
  });

  const conversationAllowed = conversationUnavailableReason === null;
  const filesAllowed = filesUnavailableReason === null;
  const filesBlockedOnlyByRestore =
    restorableCheckpoint !== null &&
    filesUnavailableReason === "restore_in_progress";
  const conversationAndFilesAllowed =
    conversationAllowed && (filesAllowed || filesBlockedOnlyByRestore);

  let defaultMode: RewindMode;
  if (conversationAndFilesAllowed) {
    defaultMode = "conversation_and_files";
  } else if (params.entryPoint === "checkpoint" && filesAllowed) {
    defaultMode = "files_only";
  } else if (conversationAllowed) {
    defaultMode = "conversation_only";
  } else if (filesAllowed) {
    defaultMode = "files_only";
  } else {
    defaultMode = "conversation_only";
  }

  return {
    isGitRepo,
    isFirstTurn,
    precedingTurn,
    restorableCheckpoint,
    conversationAllowed,
    conversationUnavailableReason,
    filesAllowed,
    filesUnavailableReason,
    conversationAndFilesAllowed,
    defaultMode,
  };
}

// Reports whether turn-level edit-and-resend should skip the rewind dialog and load directly into the composer.
export function shouldSkipRewindDialogForTurn(
  availability: RewindAvailability,
  composerEditable: boolean,
): boolean {
  return (
    composerEditable &&
    !availability.conversationAllowed &&
    !availability.filesAllowed &&
    !availability.conversationAndFilesAllowed
  );
}

// Reports whether the unified rewind dialog primary CTA can be submitted in the current mode.
export function canSubmitRewind(params: {
  mode: RewindMode;
  target?: ForkThreadTarget;
  availability: RewindAvailability;
  preview: CheckpointRestorePreview | null;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  previewLoading: boolean;
  scope?: CheckpointRestoreScope;
  previewError?: unknown;
}): boolean {
  if (params.submitting) return false;
  if (params.mode === "conversation_only") {
    return params.availability.conversationAllowed;
  }
  const ignoreRestoreInProgress =
    params.mode === "conversation_and_files" &&
    params.target === "new_worktree" &&
    params.availability.filesUnavailableReason === "restore_in_progress";
  const restoreReady = canSubmitCheckpointRestore({
    preview: params.preview,
    selectedPaths: params.selectedPaths,
    confirmOverwriteConflicts: params.confirmOverwriteConflicts,
    submitting: params.submitting,
    loading: params.previewLoading,
    scope: params.scope,
    previewError: params.previewError
      ? (params.previewError as Parameters<
          typeof canSubmitCheckpointRestore
        >[0]["previewError"])
      : null,
    ignoreRestoreInProgress,
  });
  if (params.mode === "files_only") {
    return params.availability.filesAllowed && restoreReady;
  }
  if (params.availability.filesUnavailableReason === "restore_in_progress") {
    return (
      params.availability.conversationAndFilesAllowed &&
      params.availability.restorableCheckpoint !== null &&
      params.availability.isGitRepo &&
      params.target === "new_worktree" &&
      restoreReady
    );
  }
  return params.availability.conversationAndFilesAllowed && restoreReady;
}
