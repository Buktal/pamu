/**
 * Navigation and host reveal handlers for `ManagedWorktreesDialog`.
 */
import type {
  ManagedWorktreeInfo,
  ManagedWorktreeThreadRef,
} from "@pamu/contracts";
import { revealWorkspacePath } from "@/agent/shell";
import { appToast, useNavigationStore, useWorkbenchSyncStore } from "@/state";

// Connects navigation, workspace switching, and OS reveal actions for ManagedWorktreesDialog.
export function useManagedWorktreesNavigationHandlers(
  workspaceId: string | null,
  closeDialog: () => void,
) {
  const selectThread = useNavigationStore((state) => state.selectThread);

  // Navigates to a linked thread from the dialog.
  const handleOpenThread = (thread: ManagedWorktreeThreadRef) => {
    if (!workspaceId) return;
    closeDialog();
    selectThread(thread.threadId, workspaceId);
  };

  // Buffers the worktree handoff and navigates atomically to the workspace Home view.
  const handleStartThreadInWorktree = (worktree: ManagedWorktreeInfo) => {
    closeDialog();
    useWorkbenchSyncStore
      .getState()
      .requestStartThreadInWorktree(worktree.workspaceId, worktree.path);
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
