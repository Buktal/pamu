/**
 * External interface for the `features/threads` module.
 * Exposes `ThreadView`, `ThreadExportMenu`, single-source thread activity derivation,
 * the headless turn submission pipeline, and unified thread UI cleanup registered into `draftStore`.
 */
import { useDraftStore } from "@/state";
import { useQuestionDraftStore } from "./interactions/questionDraftStore";
import { TurnSubmitGuard, threadSubmitRegistry } from "./submission";
import { threadViewMemory } from "./threadViewMemory";

export {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
  type ForkAvailability,
} from "./fork";
export {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
} from "./submission";
export { ThreadExportMenu } from "./ThreadExportMenu";
export { ThreadView } from "./ThreadView";
export { SubagentDetailPane } from "./turn/SubagentDetailPane";
export { SubagentStatusAvatar } from "./turn/SubagentSummaryRow";
export { useThreadExport } from "./useThreadExport";
export { TurnSubmitGuard, threadSubmitRegistry };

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
