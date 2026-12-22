/**
 * Unit tests for `createPullRequestStore` and `pullRequestStore`:
 * per-ExecutionRoot isolation, stale-response cancellation, 60-second visibility cooldown throttle,
 * explicit `forceRefresh`, branch-switch invalidation, `gitWorkflowStore` PR sync callback,
 * create-dialog prepare/submit/failure-preservation lifecycle, and reverse linked-thread loading.
 */
import { describe, expect, test } from "bun:test";
import {
  type BranchPullRequestStatus,
  type CreatePullRequestResult,
  PR_CACHE_TTL_MS,
  type PreparePullRequestResult,
  type PullRequestLinkedThread,
  type PullRequestSnapshot,
  type ThreadPullRequestLink,
} from "@pamu/contracts";
import { resetPullRequestStoreForTests } from "#test/support/resetPullRequestStore";
import { CommandFailure } from "@/agent/errors";
import {
  createPullRequestStore,
  getExecutionRootPullRequestSlice,
  getThreadPullRequestLinksSlice,
  isPullRequestDialogOpen,
  MAX_CACHED_PR_THREADS,
  type PullRequestStoreTransport,
  pullRequestStore,
} from "@/features/workspace/pull-requests";
import { buildExecutionRootKey } from "@/lib/executionRoot";

// Builds a deferred promise for deterministic in-flight concurrency and stale-response tests.
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Builds a deterministic PullRequestSnapshot fixture.
function makePr(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  return {
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR panel",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
    baseBranch: "main",
    authorLogin: "Buktal",
    reviewDecision: "approved",
    reviewers: [],
    checksState: "passing",
    checks: [],
    mergeability: "mergeable",
    mergeStateStatus: "CLEAN",
    additions: 88,
    deletions: 14,
    changedFiles: 5,
    updatedAt: "2026-12-03T10:00:00Z",
    fetchedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// Builds a BranchPullRequestStatus fixture.
function makeBranchStatus(
  overrides: Partial<BranchPullRequestStatus> = {},
): BranchPullRequestStatus {
  return {
    available: true,
    unavailableReason: null,
    message: null,
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    currentBranch: "feat/pr-panel",
    pullRequest: null,
    compareUrl: "https://github.com/Buktal/pamu/compare/main...feat/pr-panel",
    fromCache: false,
    retryAfterMs: null,
    ...overrides,
  };
}

// Builds a PreparePullRequestResult fixture.
function makePrepare(
  overrides: Partial<PreparePullRequestResult> = {},
): PreparePullRequestResult {
  return {
    ready: true,
    unavailableReason: null,
    message: null,
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    headBranch: "feat/pr-panel",
    defaultBaseBranch: "release/v0.2",
    branchPushed: true,
    aheadCount: 0,
    behindCount: 0,
    headEqualsBase: false,
    existingPullRequest: null,
    suggestedTitle: "feat: add PR review UI",
    suggestedBody: "## Summary\n- Add dialog and popover",
    compareUrl:
      "https://github.com/Buktal/pamu/compare/release/v0.2...feat/pr-panel",
    ghVersion: "2.65.0",
    ghAccount: "Buktal",
    ...overrides,
  };
}

// Builds a default no-op transport overridden per test.
function makeTransport(
  overrides: Partial<PullRequestStoreTransport> = {},
): PullRequestStoreTransport {
  return {
    getBranchPullRequestStatus: async () => makeBranchStatus(),
    preparePullRequest: async () => makePrepare(),
    createPullRequest: async () => ({
      outcome: "created",
      pullRequest: makePr(),
    }),
    listThreadPullRequests: async () => [],
    listPullRequestLinkedThreads: async () => [],
    ...overrides,
  };
}

describe("createPullRequestStore", () => {
  test("isolates PR snapshots per ExecutionRoot and discards late stale responses from previous root", async () => {
    const slowMain = createDeferred<BranchPullRequestStatus>();
    const wtPr = makePr({ number: 202, headBranch: "wt/feature" });
    const syncedPrs: Array<PullRequestSnapshot | null> = [];

    const store = createPullRequestStore(
      makeTransport({
        getBranchPullRequestStatus: async (req) => {
          if (!req.worktreePath) {
            return slowMain.promise;
          }
          return makeBranchStatus({
            currentBranch: "wt/feature",
            pullRequest: wtPr,
          });
        },
      }),
      {
        onActiveBranchPullRequestChange: (pr) => syncedPrs.push(pr),
      },
    );

    const mainKey = buildExecutionRootKey("ws-1", null);
    const wtKey = buildExecutionRootKey("ws-1", "/worktrees/wt-a");

    // Start fetch on main root, then switch immediately to worktree root.
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: mainKey,
      branchName: "feat/main-task",
      threadId: "thread-main",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    const mainPromise = store.getState().refreshBranchStatus();

    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: "/worktrees/wt-a",
      rootKey: wtKey,
      branchName: "wt/feature",
      threadId: "thread-wt",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().refreshBranchStatus();

    // Worktree slice owns PR #202 and synced it to gitWorkflowStore callback.
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, wtKey).status
        ?.pullRequest?.number,
    ).toBe(202);
    expect(syncedPrs[syncedPrs.length - 1]?.number).toBe(202);

    // Late resolution for main root must NEVER overwrite worktree slice or active PR callback.
    const mainPr = makePr({ number: 101, headBranch: "feat/main-task" });
    slowMain.resolve(
      makeBranchStatus({
        currentBranch: "feat/main-task",
        pullRequest: mainPr,
      }),
    );
    await mainPromise;

    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, wtKey).status
        ?.pullRequest?.number,
    ).toBe(202);
    expect(syncedPrs[syncedPrs.length - 1]?.number).toBe(202);
  });

  test("enforces 60-second cooldown throttle for automatic refreshes while allowing forceRefresh", async () => {
    let nowMs = 1_000_000;
    const calls: boolean[] = [];

    const store = createPullRequestStore(
      makeTransport({
        getBranchPullRequestStatus: async (req) => {
          calls.push(req.forceRefresh ?? false);
          return makeBranchStatus({
            pullRequest: makePr({ number: 100 + calls.length }),
          });
        },
      }),
      { now: () => nowMs },
    );

    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    // 1. Initial fetch succeeds.
    await store.getState().refreshBranchStatus();
    expect(calls).toEqual([false]);

    // 2. Within 60s window, non-forced refresh is throttled (no RPC call).
    nowMs += PR_CACHE_TTL_MS - 1;
    await store.getState().refreshBranchStatus({ forceRefresh: false });
    expect(calls).toEqual([false]);

    // 3. Explicit forceRefresh bypasses cooldown immediately.
    await store.getState().refreshBranchStatus({ forceRefresh: true });
    expect(calls).toEqual([false, true]);
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey).status
        ?.pullRequest?.number,
    ).toBe(102);

    // 4. Advancing past 60s allows automatic refresh again.
    nowMs += PR_CACHE_TTL_MS;
    await store.getState().refreshBranchStatus({ forceRefresh: false });
    expect(calls).toEqual([false, true, false]);
  });

  test("invalidates cached PR snapshot and clears active PR badge when branch switches on the same root", async () => {
    const synced: Array<PullRequestSnapshot | null> = [];
    const store = createPullRequestStore(
      makeTransport({
        getBranchPullRequestStatus: async () =>
          makeBranchStatus({
            currentBranch: "feat/branch-a",
            pullRequest: makePr({ number: 301, headBranch: "feat/branch-a" }),
          }),
      }),
      { onActiveBranchPullRequestChange: (pr) => synced.push(pr) },
    );

    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/branch-a",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().refreshBranchStatus();
    expect(synced[synced.length - 1]?.number).toBe(301);
    await store.getState().openCreatePullRequestDialog();
    expect(store.getState().dialogOpen).toBe(true);

    // Switching to another branch on the same root immediately drops stale PR #301 and closes stale dialog.
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/branch-b",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    expect(synced[synced.length - 1]).toBeNull();
    expect(store.getState().dialogOpen).toBe(false);
    expect(store.getState().prepareResult).toBeNull();
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey).status,
    ).toBeNull();
  });

  test("prepares, creates Draft PR, locks dialog while submitting, updates cache, and loads linked threads", async () => {
    const createDeferredResult = createDeferred<CreatePullRequestResult>();
    const createdPr = makePr({
      number: 555,
      state: "draft",
      isDraft: true,
      baseBranch: "release/v0.2",
      title: "feat: custom PR title",
    });
    const linkedFixture: PullRequestLinkedThread[] = [
      {
        threadId: "t-1",
        workspaceId: "ws-1",
        threadTitle: "Implement PR dialog",
        archived: false,
        worktreePath: null,
        worktreeBranch: "feat/pr-panel",
        source: "created",
        linkedAt: 1_700_000_000,
        updatedAt: 1_700_000_100,
      },
    ];

    let capturedDraft = false;
    let capturedBase = "";
    const synced: Array<PullRequestSnapshot | null> = [];

    const store = createPullRequestStore(
      makeTransport({
        preparePullRequest: async () => makePrepare(),
        createPullRequest: async (req) => {
          capturedDraft = req.draft;
          capturedBase = req.baseBranch;
          return createDeferredResult.promise;
        },
        listPullRequestLinkedThreads: async () => linkedFixture,
      }),
      { onActiveBranchPullRequestChange: (pr) => synced.push(pr) },
    );

    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    await store.getState().openCreatePullRequestDialog();
    expect(store.getState().dialogOpen).toBe(true);
    expect(store.getState().baseBranch).toBe("release/v0.2");
    expect(store.getState().title).toBe("feat: add PR review UI");

    store.getState().setTitle("feat: custom PR title");
    store.getState().setDraft(true);

    const submitPromise = store.getState().submitCreatePullRequest();
    expect(store.getState().creating).toBe(true);

    // Attempting to close while creating must be ignored.
    store.getState().closePullRequestDialog();
    expect(store.getState().dialogOpen).toBe(true);

    createDeferredResult.resolve({
      outcome: "created",
      pullRequest: createdPr,
    });
    const ok = await submitPromise;

    expect(ok).toBe(true);
    expect(capturedDraft).toBe(true);
    expect(capturedBase).toBe("release/v0.2");
    expect(store.getState().creating).toBe(false);
    expect(store.getState().createResult?.pullRequest.number).toBe(555);
    expect(synced[synced.length - 1]?.number).toBe(555);

    // Linked threads were automatically refreshed for the newly created PR.
    const slice = getExecutionRootPullRequestSlice(
      store.getState().byRoot,
      rootKey,
    );
    expect(slice.status?.pullRequest?.number).toBe(555);
    expect(slice.linkedThreads).toEqual(linkedFixture);
  });

  test("preserves create form draft and surfaces structured failure code/errorId on create error", async () => {
    const store = createPullRequestStore(
      makeTransport({
        preparePullRequest: async () => makePrepare(),
        createPullRequest: async () => {
          throw new CommandFailure({
            code: "pull_request_permission_denied",
            errorId: "err-pr-perm-42",
            message: "Permission denied",
          });
        },
      }),
    );

    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("My preserved draft title");
    store.getState().setBody("My preserved body");

    const ok = await store.getState().submitCreatePullRequest();
    expect(ok).toBe(false);
    expect(store.getState().title).toBe("My preserved draft title");
    expect(store.getState().body).toBe("My preserved body");
    expect(store.getState().createErrorCode).toBe(
      "pull_request_permission_denied",
    );
    expect(store.getState().createErrorId).toBe("err-pr-perm-42");
  });

  test("exposes singleton isPullRequestDialogOpen predicate for shell modal registration", () => {
    resetPullRequestStoreForTests();
    expect(isPullRequestDialogOpen()).toBe(false);
    pullRequestStore.setState({ dialogOpen: true });
    expect(isPullRequestDialogOpen()).toBe(true);
    resetPullRequestStoreForTests();
    expect(isPullRequestDialogOpen()).toBe(false);
  });

  test("loads forward thread PR links, discards stale responses, bounds cache at MAX_CACHED_PR_THREADS, and auto-refreshes after PR creation", async () => {
    const makeLink = (
      threadId: string,
      prNumber: number,
    ): ThreadPullRequestLink => ({
      threadId,
      host: "github.com",
      repositoryKey: "Buktal/pamu",
      prNumber,
      url: `https://github.com/Buktal/pamu/pull/${prNumber}`,
      title: `feat: PR #${prNumber}`,
      state: "open",
      headBranch: `feat/pr-${prNumber}`,
      baseBranch: "main",
      reviewDecision: "approved",
      checksState: "passing",
      mergeability: "mergeable",
      source: "created",
      linkedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    });

    const slowFirst = createDeferred<ThreadPullRequestLink[]>();
    let callCount = 0;
    const store = createPullRequestStore(
      makeTransport({
        preparePullRequest: async () => makePrepare(),
        createPullRequest: async () => ({
          outcome: "created",
          pullRequest: makePr({ number: 701 }),
        }),
        listThreadPullRequests: async (threadId) => {
          callCount += 1;
          if (threadId === "t-race" && callCount === 1) {
            return slowFirst.promise;
          }
          if (threadId === "t-err") {
            throw new Error("SQLite read failed");
          }
          if (threadId === "t-create") {
            return [makeLink("t-create", 701)];
          }
          return [makeLink(threadId, 42)];
        },
      }),
    );

    // Stale in-flight response for `t-race` must not overwrite newer result.
    const firstReq = store.getState().loadThreadPullRequests("t-race");
    const secondReq = store.getState().loadThreadPullRequests("t-race");
    await secondReq;
    slowFirst.resolve([makeLink("t-race", 999)]);
    await firstReq;
    expect(
      getThreadPullRequestLinksSlice(
        store.getState().threadLinksByThreadId,
        "t-race",
      ).items.map((item) => item.prNumber),
    ).toEqual([42]);

    // Errors are surfaced on the thread slice without throwing.
    await store.getState().loadThreadPullRequests("t-err");
    expect(
      getThreadPullRequestLinksSlice(
        store.getState().threadLinksByThreadId,
        "t-err",
      ).error,
    ).toContain("SQLite read failed");

    // Creating a PR automatically refreshes forward thread links for the active thread.
    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "t-create",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().openCreatePullRequestDialog();
    expect(await store.getState().submitCreatePullRequest()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      getThreadPullRequestLinksSlice(
        store.getState().threadLinksByThreadId,
        "t-create",
      ).items.map((item) => item.prNumber),
    ).toEqual([701]);

    // Enforces explicit 64-thread LRU eviction bound.
    for (let i = 0; i < MAX_CACHED_PR_THREADS + 5; i += 1) {
      await store.getState().loadThreadPullRequests(`t-bound-${i}`);
    }
    expect(
      Object.keys(store.getState().threadLinksByThreadId).length,
    ).toBeLessThanOrEqual(MAX_CACHED_PR_THREADS);
  });
});
