/**
 * External interface for the `features/threads` module.
 * Exposes `ThreadView`, `ThreadExportMenu`, single-source thread activity derivation,
 * the headless turn submission pipeline, and unified thread UI cleanup registered into `draftStore`.
 */
import { useDraftStore } from "@/state";
import { useQuestionDraftStore } from "./interactions/questionDraftStore";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "./submission";
import { threadViewMemory } from "./threadViewMemory";

export type { PrimedThreadSearch } from "@/state";
export {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
  type ForkAvailability,
} from "./fork";
export {
  type ComposerSubmissionSnapshot,
  deriveThreadActivity,
  ensureLatestHistoryTail,
  type HandoffFailedHomeSubmissionParams,
  handoffFailedHomeSubmission,
  persistTurnExecutionDefaults,
  readComposerSubmissionSnapshot,
  type SubmitComposerTurnParams,
  type SubmitComposerTurnResult,
  type SubmitRecoveryContinuationParams,
  type SubmitRetryTurnParams,
  submitComposerTurn,
  submitRecoveryContinuation,
  submitRetryTurn,
  type ThreadActivityInput,
  type ThreadActivityPhase,
  type ThreadActivityState,
  type ThreadComposerMode,
  type TurnExecutionSettings,
  type TurnSubmissionTransport,
} from "./submission";
export { ThreadExportMenu, useThreadExport } from "./ThreadExportMenu";
export { ThreadView } from "./ThreadView";
export { SubagentDetailPane } from "./turn/SubagentDetailPane";
export { SubagentStatusAvatar } from "./turn/SubagentSummaryRow";
export { dispatchIdempotentTurn, TurnSubmitGuard, threadSubmitRegistry };

// Purges all renderer-local UI state owned by features/threads (scroll/disclosure memory, question drafts, submit guard).
export function clearThreadUiState(threadId: string): void {
  threadViewMemory.clearThread(threadId);
  useQuestionDraftStore.getState().clearThreadDrafts(threadId);
  threadSubmitRegistry.clear(threadId);
}

useDraftStore.subscribe((state, prev) => {
  if (
    state.lastClearedThread &&
    state.lastClearedThread !== prev.lastClearedThread
  ) {
    clearThreadUiState(state.lastClearedThread.threadId);
  }
});
