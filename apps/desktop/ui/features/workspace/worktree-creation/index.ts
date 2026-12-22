/**
 * Narrow public facade for managed Worktree creation, progress/recovery stage,
 * Sidebar/TitleBar indicators and popovers, and missing-Worktree rebuild recovery.
 */

export {
  consumePendingStartInWorktree,
  dispatchOpenManageWorktrees,
  dispatchStartThreadInWorktree,
  OPEN_MANAGE_WORKTREES_EVENT,
  START_THREAD_IN_WORKTREE_EVENT,
  subscribeStartThreadInWorktree,
} from "@/features/workspace/worktreeShared";
export {
  HomeWorktreePicker,
  HomeWorktreeToggle,
} from "./HomeWorktreeControls";
export { MissingWorktreeBanner } from "./MissingWorktreeBanner";
export {
  type StartNewWorktreeCreationRequest,
  useHomeWorktreeState,
} from "./useHomeWorktreeState";
export { WorktreeCreationStage } from "./WorktreeCreationStage";
export {
  SidebarWorktreeIndicator,
  TitleBarWorkspaceBadge,
} from "./WorktreeInfoPopover";
export { rebuildMissingThreadWorktree } from "./worktreeCreationFlow";
export {
  buildThreadWorktreeStrategy,
  type HomeWorktreeSelection,
  isWorktreeToggleEligible,
  validateWorktreeCustomBranchName,
} from "./worktreeCreationModel";
