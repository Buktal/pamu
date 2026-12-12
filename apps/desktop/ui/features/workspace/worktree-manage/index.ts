/**
 * Narrow public facade for the Managed Worktrees management dialog, safe removal confirmation,
 * dialog store, pure display/safety helpers, and cross-feature window custom events.
 */
export {
  ManagedWorktreesDialog,
  ManagedWorktreesDialogBody,
  type ManagedWorktreesDialogBodyProps,
} from "./ManagedWorktreesDialog";
export {
  createManagedWorktreesDialogStore,
  type ManagedWorktreesDialogDeps,
  type ManagedWorktreesDialogState,
  openManagedWorktreesDialog,
  type RemoveWorktreeConfirmState,
  useManagedWorktreesDialogStore,
  type WorktreeRowError,
} from "./managedWorktreesDialogStore";
export {
  RemoveWorktreeConfirmDialog,
  RemoveWorktreeConfirmDialogBody,
  type RemoveWorktreeConfirmDialogBodyProps,
  type RemoveWorktreeConfirmDialogProps,
} from "./RemoveWorktreeConfirmDialog";
export {
  dispatchOpenManageWorktrees,
  dispatchStartThreadInWorktree,
  type ForceConfirmationInput,
  formatManagedWorktreeLabel,
  isWorktreePrunable,
  isWorktreeRemovable,
  isWorktreeUsableForNewThread,
  OPEN_MANAGE_WORKTREES_EVENT,
  type OpenManageWorktreesEventDetail,
  requiresWorktreeForceConfirmation,
  START_THREAD_IN_WORKTREE_EVENT,
  type StartThreadInWorktreeEventDetail,
  subscribeOpenManageWorktrees,
  worktreeBlockerTranslationKey,
} from "./worktreeManageModel";
