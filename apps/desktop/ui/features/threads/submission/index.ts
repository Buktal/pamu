/**
 * Narrow facade for headless turn submission, idempotent dispatch guards, activity phase derivation,
 * and interrupted-turn recovery classification.
 */
export {
  beginQueuedFollowupEdit,
  enqueueComposerFollowup,
  finishQueuedFollowupEditInComposer,
  flushQueuedFollowupOnTransition,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowupInComposer,
  resumePausedFollowupQueue,
  sendQueuedFollowupNow,
} from "./followupQueueOperations";
export {
  dequeueFollowup,
  enqueueFollowup,
  followupEditAttachmentScope,
  followupEditQuoteScope,
  MAX_QUEUED_FOLLOWUPS,
  MAX_QUEUED_THREADS,
  type QueuedFollowupItem,
  removeQueuedFollowup,
  reorderQueuedFollowup,
  setThreadFollowupQueue,
  useFollowupQueueStore,
} from "./followupQueueStore";
export {
  type DirectPromptSendOutcome,
  formatFailedSubmissionCopyText,
  recoverFailedTurnSubmission,
} from "./submissionRecovery";
export { deriveThreadActivity } from "./threadActivityModel";
export {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
} from "./turnSubmission";
export { TurnSubmitGuard, threadSubmitRegistry } from "./turnSubmitGuard";
