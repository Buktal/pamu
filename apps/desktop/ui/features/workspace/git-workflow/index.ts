/**
 * Narrow facade for local Git workflow dialogs (commit, push, create branch, switch-assist) and workflow store.
 */

export { GitCommitDialogBody } from "./GitCommitDialog";

export {
  GitPushDialogBody,
  type GitPushDialogBodyProps,
} from "./GitPushDialog";
export { GitWorkflowHost } from "./GitWorkflowHost";
export {
  type GitPushFailureState,
  hasMatchingBranchUpstream,
  isOpenPullRequest,
  OPEN_PULL_REQUEST_DIALOG_EVENT,
  type OpenPullRequestDialogDetail,
  resolvePushFailureCopyKeys,
  shouldShowComposerGitPill,
} from "./gitPushModel";
export { isGitWorkflowAvailable } from "./gitWorkflowModel";

export {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "./gitWorkflowStore";
