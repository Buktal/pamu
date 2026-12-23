/**
 * Narrow facade for local Git workflow dialogs (commit, push, create branch, switch-assist) and workflow store.
 */

export { GitCommitDialogBody } from "./GitCommitDialog";

export {
  GitPushDialogBody,
  type GitPushDialogBodyProps,
} from "./GitPushDialog";
export {
  type GitPushFailureState,
  hasMatchingBranchUpstream,
  resolvePushFailureCopyKeys,
  shouldShowComposerGitPill,
} from "./gitPushModel";
export { isGitWorkflowAvailable } from "./gitWorkflowModel";

export { gitWorkflowStore } from "./gitWorkflowStore";
