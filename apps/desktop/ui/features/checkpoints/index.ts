/**
 * Public entry point for the workspace checkpoints UI domain.
 * Exposes the turn-end checkpoint summary card, unified `<CodeView>` turn diff dialog,
 * host-mounted restore preview & conflict dialog, interrupted-restore banner, restore dialog
 * store, workbench synchronization helper, and pure domain models.
 */
export {
  CheckpointDiffDialog,
  CheckpointDiffDialogBody,
  type CheckpointDiffDialogBodyProps,
  type CheckpointDiffDialogProps,
  fetchTurnCheckpointDiff,
} from "./CheckpointDiffDialog";
export {
  CheckpointRestoreDialog,
  CheckpointRestoreDialogBody,
  type CheckpointRestoreDialogBodyProps,
} from "./CheckpointRestoreDialog";
export {
  type CheckpointFileKindBadgeMeta,
  type CheckpointRestoreAvailability,
  type CheckpointRestoreContext,
  type CheckpointRestoreDisabledReason,
  type CheckpointStatusBadgeMeta,
  type ClassifiedCheckpointDiff,
  classifyCheckpointDiff,
  getCheckpointFileKindBadge,
  isCheckpointCardVisible,
  resolveCheckpointEmptyDetail,
  resolveCheckpointRestoreAvailability,
  resolveCheckpointStatusBadge,
  splitCheckpointPath,
} from "./checkpointModel";
export {
  buildInlineDiffCacheKey,
  type CheckpointRestoreDialogDataState,
  type CheckpointRestoreDialogDeps,
  type CheckpointRestoreDialogRequest,
  type CheckpointRestoreDialogState,
  checkpointRestoreDialogStore,
  closeCheckpointRestoreDialog,
  createCheckpointRestoreDialogStore,
  type OpenCheckpointRestoreDialogInput,
  openCheckpointRestoreDialog,
  useCheckpointRestoreDialogStore,
} from "./checkpointRestoreDialogStore";
export {
  canSubmitCheckpointRestore,
  createDefaultRestoreSelection,
  formatCheckpointErrorWithId,
  type GroupedCheckpointRestoreFiles,
  getRestoreActionBadge,
  getRestoreBlockedReasonKey,
  getRestoreFileReasonKey,
  getSelectedConflictPaths,
  getSelectedUnsavedPaths,
  groupCheckpointRestoreFiles,
  hasLaterRestorableCheckpoint,
  isConflictClassification,
  type ParsedCheckpointError,
  parseCheckpointError,
  type RestoreActionBadgeMeta,
  requiresConflictOverwriteConfirmation,
  setSafeFilesSelection,
  toggleRestoreFileSelection,
} from "./checkpointRestoreModel";
export {
  type CheckpointWorkbenchSyncDeps,
  collectAffectedParentDirs,
  collectDirtyPathsForExecutionRoot,
  resolveEditorRootKeyForExecutionRoot,
  type SyncWorkbenchAfterCheckpointParams,
  syncWorkbenchAfterCheckpointMutation,
} from "./checkpointWorkbenchSync";
export {
  executeInterruptedRestoreDismiss,
  executeInterruptedRestoreRollback,
  type InterruptedRestoreActionDeps,
  type InterruptedRestoreActionOutcome,
  InterruptedRestoreBanner,
  type InterruptedRestoreBannerProps,
  InterruptedRestoreBannerView,
  type InterruptedRestoreBannerViewProps,
} from "./InterruptedRestoreBanner";
export {
  TurnCheckpointCard,
  type TurnCheckpointCardProps,
} from "./TurnCheckpointCard";
