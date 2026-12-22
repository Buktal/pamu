/**
 * Narrow public facade for the Managed Worktrees management dialog, safe removal confirmation,
 * dialog store, pure display/safety helpers, and cross-feature window custom events.
 */
export {
  ManagedWorktreesDialog,
  ManagedWorktreesDialogBody,
} from "./ManagedWorktreesDialog";
export {
  createManagedWorktreesDialogStore,
  openManagedWorktreesDialog,
  useManagedWorktreesDialogStore,
} from "./managedWorktreesDialogStore";
export { RemoveWorktreeConfirmDialogBody } from "./RemoveWorktreeConfirmDialog";
export {
  dispatchOpenManageWorktrees,
  dispatchStartThreadInWorktree,
  OPEN_MANAGE_WORKTREES_EVENT,
  START_THREAD_IN_WORKTREE_EVENT,
  subscribeOpenManageWorktrees,
} from "./worktreeManageModel";
