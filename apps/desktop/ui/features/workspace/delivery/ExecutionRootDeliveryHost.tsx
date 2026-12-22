/**
 * Single shell-level delivery modal host synchronizing all four execution-root delivery stores
 * and mounting branch, switch-assist, commit, push, and pull-request dialogs.
 */

import { GitBranchSwitchAssistDialog } from "@/features/workspace/git-workflow/GitBranchSwitchAssistDialog";
import { GitCommitDialog } from "@/features/workspace/git-workflow/GitCommitDialog";
import { GitCreateBranchDialog } from "@/features/workspace/git-workflow/GitCreateBranchDialog";
import { GitPushDialog } from "@/features/workspace/git-workflow/GitPushDialog";
import { GitPullRequestDialog } from "@/features/workspace/pull-requests/GitPullRequestDialog";
import { useExecutionRootDeliverySync } from "./executionRootDelivery";

// Mounts unified execution-root delivery synchronization and all five Git/PR modal dialogs at shell level.
export function ExecutionRootDeliveryHost() {
  useExecutionRootDeliverySync();

  return (
    <>
      <GitCreateBranchDialog />
      <GitBranchSwitchAssistDialog />
      <GitCommitDialog />
      <GitPushDialog />
      <GitPullRequestDialog />
    </>
  );
}
