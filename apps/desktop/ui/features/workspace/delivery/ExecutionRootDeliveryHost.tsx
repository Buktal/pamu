/**
 * Pure shell-level modal host mounting branch, switch-assist, commit, push, and pull-request
 * dialogs; reactive store synchronization lives in `shellLifecycleCoordinator`.
 */

import { GitBranchSwitchAssistDialog } from "@/features/workspace/git-workflow/GitBranchSwitchAssistDialog";
import { GitCommitDialog } from "@/features/workspace/git-workflow/GitCommitDialog";
import { GitCreateBranchDialog } from "@/features/workspace/git-workflow/GitCreateBranchDialog";
import { GitPushDialog } from "@/features/workspace/git-workflow/GitPushDialog";
import { GitPullRequestDialog } from "@/features/workspace/pull-requests/GitPullRequestDialog";

// Mounts all five Git/PR modal dialogs at shell level.
export function ExecutionRootDeliveryHost() {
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
