/**
 * Narrow public facade for the Pull Requests domain: pure projection helpers,
 * per-ExecutionRoot PR status store, host controller, create dialog, and status/checks/linked-threads popover.
 */
export {
  GitPullRequestDialogBody,
  type GitPullRequestDialogBodyProps,
} from "./GitPullRequestDialog";

export { PullRequestHost } from "./PullRequestHost";
export { navigateToPullRequestLinkedThread } from "./PullRequestLinkedThreads";
export {
  PullRequestStatusPopover,
  PullRequestStatusPopoverBody,
  type PullRequestStatusPopoverBodyProps,
} from "./PullRequestStatusPopover";
export {
  evaluatePullRequestCreateGuard,
  formatPullRequestBranchRange,
  groupPullRequestChecks,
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
  isPullRequestDialogOpen,
  MAX_CACHED_PR_THREADS,
  type PullRequestStoreTransport,
  pullRequestStore,
  usePullRequestStore,
} from "./pullRequestStore";
export {
  isMatchingActiveBranchPullRequest,
  ThreadPullRequestsPanel,
  ThreadPullRequestsPanelBody,
  type ThreadPullRequestsPanelBodyProps,
} from "./ThreadPullRequestsPanel";
export { handleOpenPullRequestEvent } from "./usePullRequestHost";
