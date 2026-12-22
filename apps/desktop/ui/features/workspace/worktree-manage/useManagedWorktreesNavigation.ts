/**
 * Navigation and host reveal handlers for `ManagedWorktreesDialog`.
 */
import type {
  ManagedWorktreeInfo,
  ManagedWorktreeThreadRef,
} from "@pamu/contracts";
import { revealWorkspacePath } from "@/agent/shell";
import { appToast, useNavigationStore } from "@/state";
import { dispatchStartThreadInWorktree } from "./worktreeManageModel";

// Connects navigation, workspace switching, and OS reveal actions for ManagedWorktreesDialog.
export function useManagedWorktreesNavigationHandlers(
  workspaceId: string | null,
  closeDialog: () => void,
) {
  const selectThread = useNavigationStore((state) => state.selectThread);
  const startNewThread = useNavigationStore((state) => state.startNewThread);

  // Navigates to a linked thread from the dialog.
  const handleOpenThread = (thread: ManagedWorktreeThreadRef) => {
    if (!workspaceId) return;
    closeDialog();
    selectThread(thread.threadId, workspaceId);
  };

  // Switches to the workspace Home view and dispatches `pamu:start-thread-in-worktree` for composer pre-selection.
  const handleStartThreadInWorktree = (worktree: ManagedWorktreeInfo) => {
    closeDialog();
    startNewThread(worktree.workspaceId);
    dispatchStartThreadInWorktree(worktree.workspaceId, worktree.path);
  };

  // Reveals a managed worktree root directory in the OS file manager via validated workspace IPC.
  const handleRevealPath = (worktree: ManagedWorktreeInfo) => {
    void revealWorkspacePath({
      workspaceId: worktree.workspaceId,
      relativePath: "",
      worktreePath: worktree.path,
    }).catch((error) => {
      appToast.errorFromUnknown(error, "errors.revealPathFailed");
    });
  };

  return { handleOpenThread, handleStartThreadInWorktree, handleRevealPath };
}
