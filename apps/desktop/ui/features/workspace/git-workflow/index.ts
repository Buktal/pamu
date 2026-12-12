/**
 * Narrow facade for local Git workflow dialogs (commit, push, create branch, switch-assist) and workflow store.
 */
export {
  GitBranchSwitchAssistDialog,
  GitBranchSwitchAssistDialogBody,
  type GitBranchSwitchAssistDialogBodyProps,
} from "./GitBranchSwitchAssistDialog";
export {
  GitCommitDialog,
  GitCommitDialogBody,
  type GitCommitDialogBodyProps,
  GitCommitPreconditionAlerts,
} from "./GitCommitDialog";
export {
  GitCreateBranchDialog,
  GitCreateBranchDialogBody,
  type GitCreateBranchDialogBodyProps,
} from "./GitCreateBranchDialog";
export {
  GitPushDialog,
  GitPushDialogBody,
  type GitPushDialogBodyProps,
} from "./GitPushDialog";
export { GitWorkflowHost } from "./GitWorkflowHost";
export {
  type CommitPushPartialState,
  canCommitAndPush,
  dispatchOpenPullRequestDialog,
  evaluatePushSubmitGuard,
  formatPushFailureDetails,
  type GitPushFailureState,
  hasMatchingBranchUpstream,
  isOpenPullRequest,
  mapCommandFailureCodeToPushFailureKind,
  OPEN_PULL_REQUEST_DIALOG_EVENT,
  type OpenPullRequestDialogDetail,
  type PushFailureCopyKeys,
  type PushSubmitBlockReason,
  type PushSubmitGuard,
  resolvePushFailureCopyKeys,
  shouldShowComposerGitPill,
} from "./gitPushModel";
export {
  buildCombinedChangedFiles,
  buildSwitchAssistContext,
  type CombinedGitChangeEntry,
  type CommitScopeSummary,
  type CommitSubmitBlockReason,
  type CommitSubmitGuard,
  computeCommitScopeSummary,
  countUniqueChangedFiles,
  evaluateCommitSubmitGuard,
  filterAndSortLocalBranches,
  type GitSwitchAssistAffectedFile,
  type GitSwitchAssistContext,
  hasGitIdentity,
  isGitWorkflowAvailable,
  isSwitchAssistOverwriteKind,
  type ResolvedGitBranchLabel,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
  resolveGitBranchLabel,
  type SwitchAssistOverwriteKind,
} from "./gitWorkflowModel";
export {
  commitBlockReasonToErrorKey,
  type GitWorkflowCallbacks,
  type GitWorkflowDataState,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
  type SwitchAssistStep,
} from "./gitWorkflowState";
export {
  createGitWorkflowStore,
  gitWorkflowStore,
  useGitWorkflowStore,
} from "./gitWorkflowStore";
