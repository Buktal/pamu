/**
 * Single-source derivation of active thread operational state, composer mode, banner visibility,
 * and turn admission gates so `ThreadView`, `ThreadComposerArea`, and turn submission share one
 * invariant without scattering redundant boolean checks across views and hooks.
 */

import type { Turn } from "@pamu/contracts";

export type ThreadActivityPhase =
  | "archived"
  | "instance_deleted"
  | "exit_settling"
  | "awaiting_interaction"
  | "stopping"
  | "queued"
  | "streaming"
  | "quota_readonly"
  | "workspace_missing"
  | "worktree_missing"
  | "recovering"
  | "idle";

export type ThreadComposerMode =
  | "archived"
  | "instance_deleted"
  | "quota_readonly"
  | "worktree_missing"
  | "hidden_by_interaction"
  | "interactive";

export interface ThreadActivityInput {
  isArchived: boolean;
  isInstanceDeleted: boolean;
  activeTurn: Turn | null;
  hasPendingInteraction: boolean;
  hasPendingRecovery: boolean;
  quotaReadOnly: boolean;
  workspaceMissing: boolean;
  worktreeMissing?: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  isConfirmingRecovery: boolean;
  isInterrupting: boolean;
  latestTurnId: string | null;
  retriedFailedTurnId: string | null;
  hasSubmitContent: boolean;
  attachmentsCanSubmit: boolean;
}

export interface ThreadActivityState {
  phase: ThreadActivityPhase;
  composerMode: ThreadComposerMode;
  isArchived: boolean;
  isInstanceDeleted: boolean;
  activeTurnRunning: boolean;
  activeTurnStopping: boolean;
  activeTurnInterruptible: boolean;
  isStopping: boolean;
  composerEditable: boolean;
  composerPlusDisabled: boolean;
  attachmentsDisabled: boolean;
  /** Environmental admission gate shared by Enter/submit handlers and the Send button. */
  canAcceptTurnSubmission: boolean;
  sendDisabled: boolean;
  canConfirmRecovery: boolean;
  canRetryLatestFailedTurn: boolean;
  retryDisabled: boolean;
  canInterrupt: boolean;
  showRecoveryBanner: boolean;
  showQueuedBanner: boolean;
  showInteractionDock: boolean;
}

// Derives the single operational phase in strict priority order for display and diagnostics.
function derivePhase(
  input: ThreadActivityInput,
  activeTurnRunning: boolean,
  isStopping: boolean,
): ThreadActivityPhase {
  if (input.isArchived) return "archived";
  if (input.isInstanceDeleted) return "instance_deleted";
  if (input.exitSettling) return "exit_settling";
  if (input.hasPendingInteraction) return "awaiting_interaction";
  if (isStopping) return "stopping";
  if (input.activeTurn?.status === "queued") return "queued";
  if (activeTurnRunning) return "streaming";
  if (input.quotaReadOnly) return "quota_readonly";
  if (input.workspaceMissing) return "workspace_missing";
  if (input.worktreeMissing) return "worktree_missing";
  if (input.hasPendingRecovery) return "recovering";
  return "idle";
}

// Derives the mutually exclusive composer presentation mode matching ThreadComposerArea precedence.
function deriveComposerMode(
  input: ThreadActivityInput,
  activeTurnRunning: boolean,
): ThreadComposerMode {
  if (!input.isArchived && input.hasPendingInteraction) {
    return "hidden_by_interaction";
  }
  if (input.isArchived) return "archived";
  if (input.isInstanceDeleted) return "instance_deleted";
  if (input.quotaReadOnly && !activeTurnRunning) return "quota_readonly";
  if (input.worktreeMissing && !activeTurnRunning) return "worktree_missing";
  return "interactive";
}

// Evaluates whether attachment picking/drop/paste inputs must be disabled for the current thread state.
export function isThreadComposerAttachmentsDisabled(params: {
  isArchived: boolean;
  isInstanceDeleted: boolean;
  quotaReadOnly: boolean;
  worktreeMissing?: boolean;
  activeTurnRunning: boolean;
  exitSettling: boolean;
}): boolean {
  return (
    params.isArchived ||
    params.isInstanceDeleted ||
    params.quotaReadOnly ||
    Boolean(params.worktreeMissing) ||
    params.activeTurnRunning ||
    params.exitSettling
  );
}

// Evaluates all thread activity flags, admission gates, and banner predicates from one snapshot of inputs.
export function deriveThreadActivity(
  input: ThreadActivityInput,
): ThreadActivityState {
  const worktreeMissing = Boolean(input.worktreeMissing);
  const activeTurnRunning = input.activeTurn !== null;
  const activeTurnStopping = input.activeTurn?.status === "stopping";
  const activeTurnInterruptible = activeTurnRunning && !activeTurnStopping;
  const isStopping = activeTurnStopping || input.isInterrupting;

  const baseWriteBlocked =
    input.isArchived ||
    input.isInstanceDeleted ||
    input.hasPendingInteraction ||
    input.quotaReadOnly ||
    input.workspaceMissing ||
    worktreeMissing ||
    activeTurnRunning ||
    input.exitSettling ||
    input.isSubmitting ||
    input.isConfirmingRecovery;

  const canAcceptTurnSubmission =
    !baseWriteBlocked && input.attachmentsCanSubmit;
  const sendDisabled = !input.hasSubmitContent || !canAcceptTurnSubmission;
  const canConfirmRecovery = input.hasPendingRecovery && !baseWriteBlocked;
  const latestAlreadyRetried =
    input.latestTurnId !== null &&
    input.retriedFailedTurnId === input.latestTurnId;
  const canRetryLatestFailedTurn = !baseWriteBlocked && !latestAlreadyRetried;

  return {
    phase: derivePhase(input, activeTurnRunning, isStopping),
    composerMode: deriveComposerMode(input, activeTurnRunning),
    isArchived: input.isArchived,
    isInstanceDeleted: input.isInstanceDeleted,
    activeTurnRunning,
    activeTurnStopping,
    activeTurnInterruptible,
    isStopping,
    composerEditable:
      !input.isArchived &&
      !input.isInstanceDeleted &&
      !input.quotaReadOnly &&
      !worktreeMissing &&
      !input.exitSettling &&
      !input.hasPendingInteraction,
    composerPlusDisabled:
      activeTurnRunning ||
      input.exitSettling ||
      input.quotaReadOnly ||
      worktreeMissing,
    attachmentsDisabled: isThreadComposerAttachmentsDisabled({
      isArchived: input.isArchived,
      isInstanceDeleted: input.isInstanceDeleted,
      quotaReadOnly: input.quotaReadOnly,
      worktreeMissing,
      activeTurnRunning,
      exitSettling: input.exitSettling,
    }),
    canAcceptTurnSubmission,
    sendDisabled,
    canConfirmRecovery,
    canRetryLatestFailedTurn,
    retryDisabled: !canRetryLatestFailedTurn,
    canInterrupt:
      activeTurnInterruptible && !input.isInterrupting && !input.exitSettling,
    showRecoveryBanner:
      !input.isArchived &&
      !input.isInstanceDeleted &&
      !input.quotaReadOnly &&
      !worktreeMissing &&
      input.hasPendingRecovery &&
      !input.hasPendingInteraction,
    showQueuedBanner:
      !input.isArchived && input.activeTurn?.status === "queued",
    showInteractionDock: !input.isArchived,
  };
}
