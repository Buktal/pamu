/**
 * Narrow public facade for managed Worktree creation, progress/recovery stage,
 * Sidebar/TitleBar indicators and popovers, and missing-Worktree rebuild recovery.
 */

export {
  HomeWorktreePicker,
  HomeWorktreeToggle,
} from "./HomeWorktreeControls";
export {
  type StartNewWorktreeCreationRequest,
  useHomeWorktreeState,
} from "./useHomeWorktreeState";
export { WorktreeCreationStage } from "./WorktreeCreationStage";
export {
  SidebarWorktreeIndicator,
  TitleBarWorkspaceBadge,
} from "./WorktreeInfoPopover";
export {
  rebuildMissingThreadWorktree,
  runWorktreeBootstrap,
} from "./worktreeCreationFlow";
export {
  buildThreadWorktreeStrategy,
  type HomeWorktreeSelection,
  isWorktreeToggleEligible,
  validatePullRequestReferenceInput,
  validateWorktreeCustomBranchName,
} from "./worktreeCreationModel";
