/**
 * Shared thread deletion confirmation modals used by both the sidebar and Settings -> Archive Management.
 */
export {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
} from "./BatchThreadDeleteDialog";
export {
  buildDeleteThreadOptions,
  deriveExclusiveWorktreeDeleteState,
  type ExclusiveWorktreeDeleteState,
  ThreadDeleteDialog,
  ThreadDeleteDialogBody,
  type ThreadDeleteDialogBodyProps,
} from "./ThreadDeleteDialog";
