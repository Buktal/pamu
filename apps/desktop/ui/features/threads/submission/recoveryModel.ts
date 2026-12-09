/**
 * Pure recovery-state helpers for post-restart interrupted turns and safe explicit continuation prompts.
 * Mirrored interruption reasons originate from core/src/storage/mod.rs as the single source of truth.
 */
import {
  INTERRUPTED_BY_EXIT_REASON,
  INTERRUPTED_BY_RESTART_REASON,
  INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
  INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
  type ReconciledTurn,
  type ThreadSnapshot,
  type TurnStatus,
} from "@pamu/contracts";
import { getActiveTurn } from "@/agent/projection";
import type { TranslationKey } from "@/i18n";

export {
  INTERRUPTED_BY_EXIT_REASON,
  INTERRUPTED_BY_RESTART_REASON,
  INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
  INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};

/** Safe continuation prompt modeled on T3 Code's RestartContinuation.ts::CONTINUE_PROMPT. */
export const RESTART_CONTINUATION_PROMPT =
  "Continue where you left off. Your last turn was cut short when Pamu exited or restarted, so a command or other action it started may have finished or may still be running. Before repeating anything that changes state, verify whether it already took effect; if you cannot tell, say so instead of repeating it.";

export interface ThreadRecoveryBannerModel {
  turnId: string;
  previousStatus: TurnStatus;
  hasNativeSession: boolean;
  wasNeverStarted: boolean;
  resumePrompt: string;
  reason: string;
}

// Maps known Rust-persisted interruption reasons to i18next keys so both zh-CN and en-US localize cleanly.
export function interruptedReasonKey(
  error: string | null,
): TranslationKey | null {
  if (error === INTERRUPTED_BY_RESTART_REASON) {
    return "recovery.interruptedByRestartNotice";
  }
  if (error === INTERRUPTED_UNSTARTED_BY_RESTART_REASON) {
    return "recovery.interruptedUnstartedByRestartNotice";
  }
  if (error === INTERRUPTED_BY_EXIT_REASON) {
    return "recovery.interruptedByExitNotice";
  }
  if (error === INTERRUPTED_UNSTARTED_BY_EXIT_REASON) {
    return "recovery.interruptedUnstartedByExitNotice";
  }
  return null;
}

// Determines whether a persisted interruption reason proves the prompt was never accepted by the provider.
export function isUnstartedInterruption(error: string | null): boolean {
  return (
    error === INTERRUPTED_UNSTARTED_BY_RESTART_REASON ||
    error === INTERRUPTED_UNSTARTED_BY_EXIT_REASON
  );
}

// Determines whether an interruption error string came from Pamu shutdown or restart reconciliation.
export function isExitOrRestartInterruption(error: string | null): boolean {
  return interruptedReasonKey(error) !== null;
}

// Computes whether a thread requires explicit user confirmation to resume after an exit/restart interruption.
export function findPendingThreadRecovery(params: {
  snapshot: ThreadSnapshot | null;
  reconciledTurns: readonly ReconciledTurn[];
  dismissedTurnIds: Readonly<Record<string, true>>;
}): ThreadRecoveryBannerModel | null {
  const { snapshot, reconciledTurns, dismissedTurnIds } = params;
  if (!snapshot || snapshot.turns.length === 0) return null;
  if (getActiveTurn(snapshot) !== null) return null;

  const latestTurn = snapshot.turns[snapshot.turns.length - 1];
  if (latestTurn?.status !== "interrupted") return null;
  if (dismissedTurnIds[latestTurn.id]) return null;

  const reconciled = reconciledTurns.find(
    (entry) =>
      entry.threadId === snapshot.thread.id && entry.turnId === latestTurn.id,
  );
  if (!reconciled && !isExitOrRestartInterruption(latestTurn.error)) {
    return null;
  }

  const hasNativeSession =
    reconciled?.hasNativeSession ?? Boolean(snapshot.thread.nativeSession);
  const unstarted =
    reconciled?.previousStatus === "queued" ||
    reconciled?.previousStatus === "starting" ||
    isUnstartedInterruption(latestTurn.error);
  const previousStatus: TurnStatus =
    reconciled?.previousStatus ?? (unstarted ? "starting" : "running");
  // Like T3 Code's rewindUnacceptedRuns, a turn stuck in `starting` without output never confirmed
  // provider receipt (even on turn 2+ of an existing session), so resending the original prompt is safer.
  const wasNeverStarted = unstarted && latestTurn.response.length === 0;
  const resumePrompt = wasNeverStarted
    ? latestTurn.prompt
    : RESTART_CONTINUATION_PROMPT;

  return {
    turnId: latestTurn.id,
    previousStatus,
    hasNativeSession,
    wasNeverStarted,
    resumePrompt,
    reason: latestTurn.error ?? INTERRUPTED_BY_RESTART_REASON,
  };
}
