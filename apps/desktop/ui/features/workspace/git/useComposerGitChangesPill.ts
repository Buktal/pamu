/**
 * React hook coordinating ComposerGitChangesPill popover dismissal with Git workflow dialogs.
 */
import { useEffect } from "react";
import { useGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";

// Subscribes to modal dialog flags and closes the composer popover whenever a workflow modal opens.
export function useClosePopoverOnWorkflowDialog(
  setOpen: (open: boolean) => void,
): void {
  const createBranchOpen = useGitWorkflowStore(
    (state) => state.createBranchOpen,
  );
  const switchAssistStep = useGitWorkflowStore(
    (state) => state.switchAssistStep,
  );
  const commitDialogOpen = useGitWorkflowStore(
    (state) => state.commitDialogOpen,
  );
  const pushDialogOpen = useGitWorkflowStore((state) => state.pushDialogOpen);

  useEffect(() => {
    if (
      createBranchOpen ||
      switchAssistStep !== null ||
      commitDialogOpen ||
      pushDialogOpen
    ) {
      setOpen(false);
    }
  }, [
    commitDialogOpen,
    createBranchOpen,
    pushDialogOpen,
    setOpen,
    switchAssistStep,
  ]);
}
