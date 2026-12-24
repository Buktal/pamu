/**
 * Narrow public facade for the Managed Worktrees management dialog, safe removal confirmation,
 * dialog store, and pure display/safety helpers.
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
