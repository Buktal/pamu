/**
 * Test-only helper isolating the singleton `pullRequestStore` between test cases without
 * exposing any test-only `reset()` method on production store interfaces.
 */
import { pullRequestStore } from "@/features/workspace/pull-requests";

// Resets the singleton `pullRequestStore` state and bumps generation counters cleanly for tests.
export function resetPullRequestStoreForTests(): void {
  const store = pullRequestStore.getState();
  store.syncExecutionRoot({
    workspaceId: null,
    worktreePath: null,
    rootKey: null,
    branchName: null,
    threadId: null,
    gitAvailable: false,
    hasRemotes: false,
    detachedHead: false,
  });
  store.setCallbacks({});
  pullRequestStore.setState({
    activeRootKey: null,
    activeWorkspaceId: null,
    activeWorktreePath: null,
    activeBranch: null,
    activeThreadId: null,
    gitAvailable: false,
    hasRemotes: false,
    detachedHead: false,
    byRoot: {},
    rootOrder: [],
    threadLinksByThreadId: {},
    threadLinksOrder: [],
    statusPopoverOpen: false,
    dialogOpen: false,
    preparing: false,
    prepareResult: null,
    prepareError: null,
    prepareErrorId: null,
    baseBranch: "",
    title: "",
    body: "",
    draft: false,
    creating: false,
    createResult: null,
    createError: null,
    createErrorCode: null,
    createErrorId: null,
  });
}
