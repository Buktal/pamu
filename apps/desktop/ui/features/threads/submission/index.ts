/**
 * Narrow facade for headless turn submission, idempotent dispatch guards, activity phase derivation,
 * and interrupted-turn recovery classification.
 */
export {
  beginQueuedFollowupEdit,
  enqueueComposerFollowup,
  finishQueuedFollowupEditInComposer,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowupInComposer,
  resumePausedFollowupQueue,
  sendComposerFollowupNow,
  sendQueuedFollowupNow,
} from "./followupQueueOperations";
export {
  followupEditAttachmentScope,
  followupEditQuoteScope,
  MAX_QUEUED_FOLLOWUPS_PER_THREAD,
  useFollowupQueueStore,
} from "./followupQueueStore";
export {
  formatFailedSubmissionCopyText,
  recoverFailedTurnSubmission,
} from "./submissionRecovery";
export { deriveThreadActivity } from "./threadActivityModel";
export {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  submitRetryTurn,
} from "./turnSubmission";
export { TurnSubmitGuard, threadSubmitRegistry } from "./turnSubmitGuard";
