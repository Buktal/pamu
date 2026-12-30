/**
 * Narrow public facade for the Pull Requests domain: pure projection helpers,
 * per-ExecutionRoot PR status store, host controller, create dialog, and status/checks/linked-threads popover.
 */
export {
  GitPullRequestDialogBody,
  type GitPullRequestDialogBodyProps,
} from "./GitPullRequestDialog";

export { navigateToPullRequestLinkedThread } from "./PullRequestLinkedThreads";
export {
  PullRequestStatusPopover,
  PullRequestStatusPopoverBody,
  type PullRequestStatusPopoverBodyProps,
} from "./PullRequestStatusPopover";
export {
  evaluatePullRequestCreateGuard,
  evaluatePullRequestPushAndCreateGuard,
  formatPullRequestBranchRange,
  groupPullRequestChecks,
  isPullRequestHeadEqualBase,
  resolveCheckStatusMeta,
  resolveChecksStateMeta,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
  resolveUnavailableGuidance,
} from "./pullRequestModel";
export {
  createPullRequestStore,
  getExecutionRootPullRequestSlice,
  getThreadPullRequestLinksSlice,
  MAX_CACHED_PR_THREADS,
  pullRequestStore,
  selectActiveBranchPullRequest,
  usePullRequestStore,
} from "./pullRequestStore";
export {
  isMatchingActiveBranchPullRequest,
  ThreadPullRequestsPanel,
  ThreadPullRequestsPanelBody,
  type ThreadPullRequestsPanelBodyProps,
} from "./ThreadPullRequestsPanel";
