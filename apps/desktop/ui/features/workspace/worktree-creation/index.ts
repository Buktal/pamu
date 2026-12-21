/**
 * Narrow public facade for managed Worktree creation, progress/recovery stage,
 * Sidebar/TitleBar indicators and popovers, and missing-Worktree rebuild recovery.
 */

export {
  consumePendingStartInWorktree,
  dispatchOpenManageWorktrees,
  dispatchStartThreadInWorktree,
  ensureWorktreeWindowEventBridge,
  OPEN_MANAGE_WORKTREES_EVENT,
  type OpenManageWorktreesDetail,
  START_THREAD_IN_WORKTREE_EVENT,
  type StartThreadInWorktreeDetail,
  subscribeStartThreadInWorktree,
} from "@/features/workspace/worktreeShared";
export {
  HomeWorktreePicker,
  HomeWorktreePickerPanel,
  type HomeWorktreePickerPanelProps,
  type HomeWorktreePickerProps,
  HomeWorktreeToggle,
  type HomeWorktreeToggleProps,
} from "./HomeWorktreeControls";
export {
  MissingWorktreeBanner,
  type MissingWorktreeBannerProps,
} from "./MissingWorktreeBanner";
export {
  type StartNewWorktreeCreationRequest,
  type UseHomeWorktreeStateParams,
  useHomeWorktreeState,
} from "./useHomeWorktreeState";
export {
  WorktreeCreationStage,
  type WorktreeCreationStageProps,
} from "./WorktreeCreationStage";
export {
  SidebarWorktreeIndicator,
  TitleBarWorkspaceBadge,
  type TitleBarWorkspaceBadgeProps,
  WorktreeHoverCardBody,
  WorktreeInfoPopoverBody,
  type WorktreeInfoPopoverBodyProps,
} from "./WorktreeInfoPopover";
export {
  type ContinueInMainWorkspaceParams,
  continuePendingCreationInMainWorkspace,
  type ExecuteNewWorktreeLaunchParams,
  executeNewWorktreeThreadLaunch,
  type RebuildWorktreeOutcome,
  rebuildMissingThreadWorktree,
  requestCancelWorktreeCreation,
  type WorktreeThreadLaunchOutcome,
} from "./worktreeCreationFlow";
export {
  applyCreationProgressRecord,
  buildThreadWorktreeStrategy,
  canRebuildMissingWorktree,
  createDefaultHomeWorktreeSelection,
  filterReusableWorktrees,
  formatWorktreeDisplayLabel,
  type HomeWorktreeSelection,
  isThreadWorktreeMissing,
  isWorktreeToggleEligible,
  MAX_WORKTREE_BRANCH_NAME_CHARS,
  type PendingCreationExecutionSettings,
  type PendingWorktreeCreationPhase,
  type PendingWorktreeCreationState,
  validateWorktreeCustomBranchName,
  type WorktreeBranchNameValidation,
} from "./worktreeCreationModel";
