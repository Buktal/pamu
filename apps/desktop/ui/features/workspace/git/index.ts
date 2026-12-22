/**
 * Public entry point for shared local Git state, single-source write-lease store,
 * domain projection helpers, watcher synchronization, branch switcher, switch-assist flow,
 * local commit dialog, and composer-dock changes summary pill.
 */

export {
  GitCommitDialogBody,
  GitPushDialogBody,
  type GitPushDialogBodyProps,
  type GitPushFailureState,
  gitWorkflowStore,
  hasMatchingBranchUpstream,
  isGitWorkflowAvailable,
  resolvePushFailureCopyKeys,
  shouldShowComposerGitPill,
} from "@/features/workspace/git-workflow";
export {
  ComposerGitChangesPill,
  ComposerGitChangesPillTrigger,
  ComposerGitChangesPopoverBody,
} from "./ComposerGitChangesPill";

export { GitBranchSwitcher } from "./GitBranchSwitcher";
export {
  buildStagedChangeRows,
  buildUnstagedChangeRows,
  classifyGitDiffView,
  type GitChangeSectionKind,
  type GitChangeVirtualRow,
  getGitChangeBadgeMeta,
  splitChangePath,
} from "./gitModel";
export { useWorkspaceGitSync } from "./useWorkspaceGitSync";
export {
  type GitDiffViewStyle,
  useWorkspaceGitStore,
  workspaceGitStore,
} from "./workspaceGitStore";
export {
  useMutationWriteLeaseBlocked,
  useWriteLeaseBusy,
} from "./writeLeaseStore";
