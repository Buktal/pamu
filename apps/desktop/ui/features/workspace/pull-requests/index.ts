/**
 * Narrow public facade for the Pull Requests domain: pure projection helpers,
 * per-ExecutionRoot PR status store, host controller, create dialog, and status/checks/linked-threads popover.
 */
export {
  GitPullRequestDialogBody,
  type GitPullRequestDialogBodyProps,
} from "./GitPullRequestDialog";
export { getPullRequestCheckRowKey } from "./PullRequestChecksList";
export { navigateToPullRequestLinkedThread } from "./PullRequestLinkedThreads";
export {
  PullRequestStatusPopover,
  PullRequestStatusPopoverBody,
  type PullRequestStatusPopoverBodyProps,
} from "./PullRequestStatusPopover";
export {
  buildAutoFixAllPrompt,
  buildCheckFailurePrompt,
  buildReviewThreadPrompt,
  PR_AGENT_PROMPT_MAX_CHARS,
  resolveAgentDispatchAvailability,
} from "./pullRequestAgentActions";
export {
  evaluatePullRequestCreateGuard,
  evaluatePullRequestPushAndCreateGuard,
  formatPullRequestBranchRange,
  formatPullRequestRef,
  groupPullRequestChecks,
  isPullRequestHeadEqualBase,
  resolveCheckStatusMeta,
  resolveChecksStateMeta,
  resolvePullRequestForgeKind,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
  resolveUnavailableGuidance,
} from "./pullRequestModel";
export {
  buildPullRequestCheckLogKey,
  createPullRequestStore,
  getExecutionRootPullRequestSlice,
  getPullRequestCheckLogSlice,
  getPullRequestReviewThreadsSlice,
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
