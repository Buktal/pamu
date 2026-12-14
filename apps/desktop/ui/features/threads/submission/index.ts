/**
 * Narrow facade for headless turn submission, idempotent dispatch guards, activity phase derivation,
 * and interrupted-turn recovery classification.
 */
export {
  buildThreadPromptHistory,
  dequeueFollowup,
  enqueueComposerFollowup,
  enqueueFollowup,
  extractAssistantTurnMarkdown,
  flushQueuedFollowupOnTransition,
  MAX_QUEUED_FOLLOWUPS,
  MAX_QUEUED_THREADS,
  type QueuedFollowupItem,
  removeQueuedFollowup,
  setThreadFollowupQueue,
  stepPromptHistory,
  useFollowupQueueStore,
  useThreadDailyDriver,
} from "./followupQueue";
export {
  findPendingThreadRecovery,
  interruptedReasonKey,
  isExitOrRestartInterruption,
  isUnstartedInterruption,
  RESTART_CONTINUATION_PROMPT,
  type ThreadRecoveryBannerModel,
} from "./recoveryModel";
export {
  deriveThreadActivity,
  isThreadComposerAttachmentsDisabled,
  type ThreadActivityInput,
  type ThreadActivityPhase,
  type ThreadActivityState,
  type ThreadComposerMode,
} from "./threadActivityModel";
export {
  type ComposerSubmissionSnapshot,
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
  type TurnExecutionSettings,
  type TurnSubmissionTransport,
} from "./turnSubmission";
export {
  type DispatchIdempotentTurnOptions,
  dispatchIdempotentTurn,
  type PreparedSubmission,
  TurnSubmitGuard,
  TurnSubmitRegistry,
  threadSubmitRegistry,
} from "./turnSubmitGuard";
