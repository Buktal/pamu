/**
 * Narrow facade for shell runtime lifecycle, continuation barriers, exit confirmation, and host fallback notice.
 */
export {
  type BarrierTranslateFn,
  type ContinuationBarrierDeps,
  type ContinuationBarrierScope,
  classifyExitContinuationMode,
  type ExitContinuationMode,
  type ExitContinuationSummaryInput,
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  focusFailedSaveTab,
  registerExitSettlingReleaser,
  releaseExitSettlingLock,
  runDiscardAndContinueBarrier,
  runSaveAndContinueBarrier,
  type SaveAllDirtyAndFocusOutcome,
  type SaveAndContinueBarrierOutcome,
  saveAllDirtyAndFocusFailure,
} from "./continuationBarrier";
export { DesktopHostRequiredNotice } from "./DesktopHostRequiredNotice";
export {
  ExitConfirmDialog,
  ExitConfirmDialogBody,
  type ExitConfirmDialogBodyProps,
} from "./ExitConfirmDialog";
export { ExitPendingWorkSummary } from "./ExitPendingWorkSummary";
export {
  type ExitActionOverrides,
  MAX_DISMISSED_RECOVERY_IDS,
  type SaveAllAndExitOutcome,
  useLifecycleStore,
} from "./lifecycleStore";
export {
  type RegisterGlobalShellShortcutsParams,
  registerGlobalShellShortcuts,
  registerShellModalPredicates,
  subscribeHostMenuActions,
  subscribeSettingsLanguageSync,
  useShellRuntime,
} from "./shellRuntime";
