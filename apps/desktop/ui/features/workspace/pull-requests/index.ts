/**
 * Narrow public facade for the Pull Requests domain: pure projection helpers,
 * per-ExecutionRoot PR status store, host controller, create dialog, and status/checks/linked-threads popover.
 */
export {
  GitPullRequestDialog,
  GitPullRequestDialogBody,
  type GitPullRequestDialogBodyProps,
} from "./GitPullRequestDialog";
export {
  PullRequestChecksList,
  type PullRequestChecksListProps,
} from "./PullRequestChecksList";
export {
  handleOpenPullRequestEvent,
  PullRequestHost,
} from "./PullRequestHost";
export {
  type NavigateToLinkedThreadOptions,
  navigateToPullRequestLinkedThread,
  PullRequestLinkedThreads,
  type PullRequestLinkedThreadsProps,
} from "./PullRequestLinkedThreads";
export {
  PullRequestStatusPopover,
  PullRequestStatusPopoverBody,
  type PullRequestStatusPopoverBodyProps,
  type PullRequestStatusPopoverProps,
} from "./PullRequestStatusPopover";
export {
  evaluatePullRequestCreateGuard,
  formatPullRequestBranchRange,
  type GroupedPullRequestChecks,
  groupPullRequestChecks,
  type PullRequestChecksStateMeta,
  type PullRequestCreateBlockReason,
  type PullRequestCreateGuard,
  type PullRequestSemanticMeta,
  type PullRequestUnavailableGuidance,
  resolveCheckStatusMeta,
  resolveChecksStateMeta,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
  resolveUnavailableGuidance,
} from "./pullRequestModel";
export {
  createPullRequestStore,
  type ExecutionRootPullRequestSlice,
  getExecutionRootPullRequestSlice,
  getThreadPullRequestLinksSlice,
  isPullRequestDialogOpen,
  MAX_CACHED_PR_THREADS,
  type PullRequestStoreDeps,
  type PullRequestStoreState,
  type PullRequestStoreTransport,
  pullRequestStore,
  type SyncExecutionRootParams,
  type ThreadPullRequestLinksSlice,
  usePullRequestStore,
} from "./pullRequestStore";
export {
  isMatchingActiveBranchPullRequest,
  ThreadPullRequestsPanel,
  ThreadPullRequestsPanelBody,
  type ThreadPullRequestsPanelBodyProps,
  type ThreadPullRequestsPanelProps,
} from "./ThreadPullRequestsPanel";
