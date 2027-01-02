/**
 * Unit tests for `createPullRequestStore` and `pullRequestStore`:
 * per-ExecutionRoot isolation, stale-response cancellation, 60-second visibility cooldown throttle,
 * explicit `forceRefresh`, branch-switch invalidation, `gitWorkflowStore` PR sync callback,
 * create-dialog prepare/submit/failure-preservation lifecycle, and reverse linked-thread loading.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type BranchPullRequestStatus,
  type CreatePullRequestResult,
  PR_CACHE_TTL_MS,
  type PreparePullRequestResult,
  type PullRequestLinkedThread,
  type PullRequestReviewThreadsResult,
  type PullRequestSnapshot,
  type ThreadPullRequestLink,
} from "@pamu/contracts";
import { resetPullRequestStoreForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import type { AgentTransport } from "@/agent/transport";
import {
  buildPullRequestCheckLogKey,
  createPullRequestStore,
  getExecutionRootPullRequestSlice,
  getPullRequestCheckLogSlice,
  getPullRequestReviewThreadsSlice,
  getThreadPullRequestLinksSlice,
  MAX_CACHED_PR_THREADS,
  selectActiveBranchPullRequest,
} from "@/features/workspace/pull-requests";
import { MAX_CACHED_PR_REVIEW_THREADS } from "@/features/workspace/pull-requests/pullRequestStoreState";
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
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR panel",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
    headOwner: null,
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
    headOwner: null,
    defaultBaseBranch: "release/v0.2",
    branchPushed: true,
    aheadCount: 0,
    behindCount: 0,
    headEqualsBase: false,
    pushRemoteName: "origin",
    targetRemoteName: "origin",
    availableTargetRemotes: [],
    isCrossRepoFork: false,
    pushedRemoteBranch: "feat/pr-panel",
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

// Installs default PR agent transport overrides for a test case.
function installPrTransport(overrides: Partial<AgentTransport> = {}) {
  return installTestTransports({
    agent: {
      getBranchPullRequestStatus: async () => makeBranchStatus(),
      preparePullRequest: async () => makePrepare(),
      createPullRequest: async () => ({
        outcome: "created",
        pullRequest: makePr(),
      }),
      listThreadPullRequests: async () => [],
      listPullRequestLinkedThreads: async () => [],
      ...overrides,
    },
  });
}

afterEach(() => {
  resetTestTransports();
  resetPullRequestStoreForTests();
});

describe("createPullRequestStore", () => {
  test("isolates PR snapshots per ExecutionRoot and discards late stale responses from previous root", async () => {
    const slowMain = createDeferred<BranchPullRequestStatus>();
    const wtPr = makePr({ number: 202, headBranch: "wt/feature" });

    installPrTransport({
      getBranchPullRequestStatus: async (req) => {
        if (!req.worktreePath) {
          return slowMain.promise;
        }
        return makeBranchStatus({
          currentBranch: "wt/feature",
          pullRequest: wtPr,
        });
      },
    });
    const store = createPullRequestStore();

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

    // Worktree slice owns PR #202 and exposes it through `selectActiveBranchPullRequest`.
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, wtKey).status
        ?.pullRequest?.number,
    ).toBe(202);
    expect(selectActiveBranchPullRequest(store.getState())?.number).toBe(202);

    // Late resolution for main root must NEVER overwrite worktree slice or active branch PR selector.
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
    expect(selectActiveBranchPullRequest(store.getState())?.number).toBe(202);
  });

  test("enforces 60-second cooldown throttle for automatic refreshes while allowing forceRefresh", async () => {
    let nowMs = 1_000_000;
    const calls: boolean[] = [];

    installPrTransport({
      getBranchPullRequestStatus: async (req) => {
        calls.push(req.forceRefresh ?? false);
        return makeBranchStatus({
          pullRequest: makePr({ number: 100 + calls.length }),
        });
      },
    });
    const store = createPullRequestStore({ now: () => nowMs });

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
    installPrTransport({
      getBranchPullRequestStatus: async () =>
        makeBranchStatus({
          currentBranch: "feat/branch-a",
          pullRequest: makePr({ number: 301, headBranch: "feat/branch-a" }),
        }),
    });
    const store = createPullRequestStore();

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
    expect(selectActiveBranchPullRequest(store.getState())?.number).toBe(301);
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
    expect(selectActiveBranchPullRequest(store.getState())).toBeNull();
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

    installPrTransport({
      preparePullRequest: async () => makePrepare(),
      createPullRequest: async (req) => {
        capturedDraft = req.draft;
        capturedBase = req.baseBranch;
        return createDeferredResult.promise;
      },
      listPullRequestLinkedThreads: async () => linkedFixture,
    });
    const store = createPullRequestStore();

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
    expect(selectActiveBranchPullRequest(store.getState())?.number).toBe(555);

    // Linked threads were automatically refreshed for the newly created PR.
    const slice = getExecutionRootPullRequestSlice(
      store.getState().byRoot,
      rootKey,
    );
    expect(slice.status?.pullRequest?.number).toBe(555);
    expect(slice.linkedThreads).toEqual(linkedFixture);
  });

  test("preserves create form draft and surfaces structured failure code/errorId on create error", async () => {
    installPrTransport({
      preparePullRequest: async () => makePrepare(),
      createPullRequest: async () => {
        throw new CommandFailure({
          code: "pull_request_permission_denied",
          errorId: "err-pr-perm-42",
          message: "Permission denied",
        });
      },
    });
    const store = createPullRequestStore();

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
    installPrTransport({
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
    });
    const store = createPullRequestStore();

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

  test("switches targetRemote preserving draft and executes inline pushAndCreatePullRequest with failure and default-branch guards", async () => {
    const prepareRemotes: Array<string | null | undefined> = [];
    const createRequests: Array<{
      targetRemote?: string | null;
      title: string;
    }> = [];
    let pushShouldFail = false;
    let previewDefaultBranch = false;
    let branchPushed = false;

    installTestTransports({
      agent: {
        preparePullRequest: async (req) => {
          prepareRemotes.push(req.targetRemote);
          return makePrepare({
            branchPushed,
            pushRemoteName: "fork",
            targetRemoteName: req.targetRemote ?? "upstream",
            isCrossRepoFork: (req.targetRemote ?? "upstream") === "upstream",
            defaultBaseBranch:
              (req.targetRemote ?? "upstream") === "upstream"
                ? "main"
                : "develop",
            headBranch: "feat/inline-pr",
            availableTargetRemotes: [
              {
                remoteName: "upstream",
                host: "github.com",
                repositoryKey: "org/repo",
                forgeKind: "github",
                isCrossRepoFork: true,
              },
              {
                remoteName: "fork",
                host: "github.com",
                repositoryKey: "user/repo",
                forgeKind: "github",
                isCrossRepoFork: false,
              },
            ],
          });
        },
        previewGitPush: async () => ({
          available: true,
          failureKind: null,
          message: null,
          localBranch: "feat/inline-pr",
          remoteName: "fork",
          remoteUrl: "https://github.com/user/repo.git",
          forgeKind: "github",
          targetBranch: "feat/inline-pr",
          upstreamBranch: null,
          setUpstream: true,
          aheadCount: 1,
          behindCount: 0,
          isDefaultBranch: previewDefaultBranch,
          defaultBranch: "main",
          dirty: false,
          commits: [],
          totalCommitCount: 1,
          commitsTruncated: false,
          availableRemotes: ["fork", "upstream"],
        }),
        pushGitBranch: async (req) => {
          if (pushShouldFail) {
            return {
              ok: false,
              operationId: req.operationId ?? "push-op-fail",
              cancelled: false,
              failureKind: "auth_failed",
              remoteName: "fork",
              remoteUrl: "https://github.com/user/repo.git",
              localBranch: "feat/inline-pr",
              targetBranch: "feat/inline-pr",
              upstreamBranch: null,
              setUpstream: true,
              outputExcerpt: "fatal: auth failed",
              outputTruncated: false,
              message: "Auth failed",
              summary: {} as never,
            };
          }
          branchPushed = true;
          return {
            ok: true,
            operationId: req.operationId ?? "push-op-ok",
            cancelled: false,
            failureKind: null,
            remoteName: "fork",
            remoteUrl: "https://github.com/user/repo.git",
            localBranch: "feat/inline-pr",
            targetBranch: "feat/inline-pr",
            upstreamBranch: "fork/feat/inline-pr",
            setUpstream: true,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: {} as never,
          };
        },
        createPullRequest: async (req) => {
          createRequests.push({
            targetRemote: req.targetRemote,
            title: req.title,
          });
          return {
            outcome: "created",
            pullRequest: makePr({ number: 808 }),
          };
        },
        listPullRequestLinkedThreads: async () => [],
      },
    });

    const store = createPullRequestStore();
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-1", null),
      branchName: "feat/inline-pr",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("My PR draft");
    store.getState().setBody("Keep this body");
    store.getState().setDraft(true);

    // Switching target remote preserves title/body/draft while updating targetRemote and baseBranch.
    await store.getState().setTargetRemote("fork");
    expect(prepareRemotes.at(-1)).toBe("fork");
    expect(store.getState().title).toBe("My PR draft");
    expect(store.getState().body).toBe("Keep this body");
    expect(store.getState().draft).toBe(true);
    expect(store.getState().baseBranch).toBe("develop");

    // Push failure keeps dialog open and preserves draft.
    pushShouldFail = true;
    expect(await store.getState().pushAndCreatePullRequest()).toBe(false);
    expect(store.getState().pushError).toContain("Auth failed");
    expect(store.getState().title).toBe("My PR draft");
    expect(store.getState().dialogOpen).toBe(true);

    // Default-branch push requires explicit inline confirmation.
    pushShouldFail = false;
    previewDefaultBranch = true;
    expect(await store.getState().pushAndCreatePullRequest()).toBe(false);
    expect(store.getState().requiresDefaultBranchPushConfirm).toBe(true);
    expect(createRequests).toHaveLength(0);

    // Confirming allows inline Push & Create PR to succeed preserving draft fields.
    store.getState().setConfirmDefaultBranchPush(true);
    expect(await store.getState().pushAndCreatePullRequest()).toBe(true);
    expect(createRequests).toEqual([
      { targetRemote: "fork", title: "My PR draft" },
    ]);
  });

  test("cancelPushBeforeCreate cancels active inline push operationId and preserves draft", async () => {
    const cancelledOps: string[] = [];
    let resolvePush!: (value: unknown) => void;

    installTestTransports({
      agent: {
        preparePullRequest: async () =>
          makePrepare({
            branchPushed: false,
            pushRemoteName: "origin",
            targetRemoteName: "origin",
            defaultBaseBranch: "main",
            headBranch: "feat/cancel-push",
          }),
        previewGitPush: async () => ({
          available: true,
          failureKind: null,
          message: null,
          localBranch: "feat/cancel-push",
          remoteName: "origin",
          remoteUrl: "https://github.com/org/repo.git",
          forgeKind: "github",
          targetBranch: "feat/cancel-push",
          upstreamBranch: null,
          setUpstream: true,
          aheadCount: 1,
          behindCount: 0,
          isDefaultBranch: false,
          defaultBranch: "main",
          dirty: false,
          commits: [],
          totalCommitCount: 1,
          commitsTruncated: false,
          availableRemotes: ["origin"],
        }),
        pushGitBranch: (req) =>
          new Promise((resolve) => {
            resolvePush = resolve;
            void req;
          }) as never,
        cancelGitPush: async (operationId) => {
          cancelledOps.push(operationId);
          resolvePush({
            ok: false,
            operationId,
            cancelled: true,
            failureKind: "cancelled",
            remoteName: "origin",
            remoteUrl: "https://github.com/org/repo.git",
            localBranch: "feat/cancel-push",
            targetBranch: "feat/cancel-push",
            upstreamBranch: null,
            setUpstream: true,
            outputExcerpt: null,
            outputTruncated: false,
            message: "Cancelled",
            summary: {} as never,
          });
          return true;
        },
      },
    });

    const store = createPullRequestStore();
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-1", null),
      branchName: "feat/cancel-push",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("Draft stays intact");
    store.getState().setBody("Body stays intact");

    const pending = store.getState().pushAndCreatePullRequest();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const activeOpId = store.getState().pushOperationId;
    expect(activeOpId).toBeTruthy();
    expect(store.getState().pushingBeforeCreate).toBe(true);

    await store.getState().cancelPushBeforeCreate();
    expect(await pending).toBe(false);
    expect(cancelledOps).toEqual([activeOpId as string]);
    expect(store.getState().pushingBeforeCreate).toBe(false);
    expect(store.getState().pushOperationId).toBeNull();
    expect(store.getState().title).toBe("Draft stays intact");
    expect(store.getState().body).toBe("Body stays intact");
    expect(store.getState().dialogOpen).toBe(true);
  });

  test("cancelPushBeforeCreate aborts during previewGitPush and during post-push preparePullRequest", async () => {
    let resolvePreview!: (value: unknown) => void;
    let pushCalls = 0;
    let createCalls = 0;
    let prepareCalls = 0;
    let resolveSecondPrepare!: (value: unknown) => void;

    installTestTransports({
      agent: {
        preparePullRequest: () => {
          prepareCalls += 1;
          if (prepareCalls === 1) {
            return Promise.resolve(
              makePrepare({
                branchPushed: false,
                pushRemoteName: "origin",
                targetRemoteName: "origin",
                defaultBaseBranch: "main",
                headBranch: "feat/latch",
              }),
            );
          }
          return new Promise((resolve) => {
            resolveSecondPrepare = resolve;
          }) as never;
        },
        previewGitPush: () =>
          new Promise((resolve) => {
            resolvePreview = resolve;
          }) as never,
        pushGitBranch: async () => {
          pushCalls += 1;
          return {
            ok: true,
            operationId: "op-pushed",
            cancelled: false,
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/org/repo.git",
            localBranch: "feat/latch",
            targetBranch: "feat/latch",
            upstreamBranch: "origin/feat/latch",
            setUpstream: true,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: {} as never,
          };
        },
        cancelGitPush: async () => true,
        createPullRequest: async () => {
          createCalls += 1;
          throw new Error("createPullRequest must not be called after cancel");
        },
      },
    });

    const store = createPullRequestStore();
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-1", null),
      branchName: "feat/latch",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("Latch PR");

    // 1. Cancel while previewGitPush is still in flight -> pushGitBranch must never run.
    const firstAttempt = store.getState().pushAndCreatePullRequest();
    await store.getState().cancelPushBeforeCreate();
    resolvePreview({
      available: true,
      localBranch: "feat/latch",
      remoteName: "origin",
      setUpstream: true,
      isDefaultBranch: false,
      message: null,
    });
    expect(await firstAttempt).toBe(false);
    expect(pushCalls).toBe(0);

    // 2. Cancel during post-push preparePullRequest -> createPullRequest must never run.
    let resolvePreview2!: (value: unknown) => void;
    installTestTransports({
      agent: {
        preparePullRequest: () =>
          new Promise((resolve) => {
            resolveSecondPrepare = resolve;
          }) as never,
        previewGitPush: () =>
          new Promise((resolve) => {
            resolvePreview2 = resolve;
          }) as never,
        pushGitBranch: async () => {
          pushCalls += 1;
          return {
            ok: true,
            operationId: "op-pushed-2",
            cancelled: false,
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/org/repo.git",
            localBranch: "feat/latch",
            targetBranch: "feat/latch",
            upstreamBranch: "origin/feat/latch",
            setUpstream: true,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: {} as never,
          };
        },
        cancelGitPush: async () => true,
        createPullRequest: async () => {
          createCalls += 1;
          throw new Error("createPullRequest must not be called after cancel");
        },
      },
    });
    const secondAttempt = store.getState().pushAndCreatePullRequest();
    resolvePreview2({
      available: true,
      localBranch: "feat/latch",
      remoteName: "origin",
      setUpstream: true,
      isDefaultBranch: false,
      message: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    store.getState().openStatusPopover();
    expect(store.getState().dialogOpen).toBe(true);
    expect(store.getState().pushingBeforeCreate).toBe(true);
    await store.getState().cancelPushBeforeCreate();
    expect(store.getState().preparing).toBe(false);
    expect(store.getState().pushingBeforeCreate).toBe(false);
    resolveSecondPrepare(
      makePrepare({
        branchPushed: true,
        pushRemoteName: "origin",
        targetRemoteName: "origin",
        defaultBaseBranch: "main",
        headBranch: "feat/latch",
      }),
    );
    expect(await secondAttempt).toBe(false);
    expect(pushCalls).toBe(1);
    expect(createCalls).toBe(0);
  });

  test("preserves prepareError when post-push preparePullRequest fails in pushAndCreatePullRequest", async () => {
    const store = createPullRequestStore();
    let prepareCalls = 0;
    installTestTransports({
      agent: {
        preparePullRequest: async () => {
          prepareCalls += 1;
          if (prepareCalls === 1) {
            return makePrepare({
              branchPushed: false,
              pushRemoteName: "origin",
              targetRemoteName: "origin",
              defaultBaseBranch: "main",
              headBranch: "feat/post-push-err",
            });
          }
          throw new Error("gh auth expired after push");
        },
        previewGitPush: async () => ({
          available: true,
          failureKind: null,
          message: null,
          localBranch: "feat/post-push-err",
          remoteName: "origin",
          remoteUrl: "https://github.com/org/repo.git",
          forgeKind: "github",
          targetBranch: "feat/post-push-err",
          upstreamBranch: null,
          setUpstream: true,
          aheadCount: 1,
          behindCount: 0,
          isDefaultBranch: false,
          defaultBranch: "main",
          dirty: false,
          commits: [],
          totalCommitCount: 1,
          commitsTruncated: false,
          availableRemotes: ["origin"],
          defaultRemote: "origin",
          targetExistsOnRemote: false,
          requiresUpstream: true,
        }),
        pushGitBranch: async () => ({
          ok: true,
          operationId: "op-post-push-err",
          cancelled: false,
          failureKind: null,
          remoteName: "origin",
          remoteUrl: "https://github.com/org/repo.git",
          localBranch: "feat/post-push-err",
          targetBranch: "feat/post-push-err",
          upstreamBranch: "origin/feat/post-push-err",
          setUpstream: true,
          outputExcerpt: null,
          outputTruncated: false,
          message: null,
          summary: {} as never,
        }),
        createPullRequest: async () => {
          throw new Error("createPullRequest must not run");
        },
      },
    });
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-1", null),
      branchName: "feat/post-push-err",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("Post push failure");
    expect(await store.getState().pushAndCreatePullRequest()).toBe(false);
    expect(store.getState().prepareResult).not.toBeNull();
    expect(store.getState().prepareError).toContain("gh auth expired");
    expect(store.getState().pushingBeforeCreate).toBe(false);
  });

  test("preserves local activeBranch key when discovering or creating a PR on a renamed upstream", async () => {
    const store = createPullRequestStore();
    const renamedPr = makePr({
      number: 912,
      headBranch: "feat-x",
      baseBranch: "main",
    });
    let returnExisting = true;
    installTestTransports({
      agent: {
        preparePullRequest: async () =>
          makePrepare({
            branchPushed: true,
            headBranch: "main",
            pushedRemoteBranch: "feat-x",
            defaultBaseBranch: "develop",
            existingPullRequest: returnExisting ? renamedPr : null,
          }),
        createPullRequest: async () => ({
          outcome: "created",
          pullRequest: renamedPr,
        }),
        listPullRequestLinkedThreads: async () => [],
      },
    });
    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "main",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    // 1. Existing PR discovered during prepare keeps local branchName === "main".
    await store.getState().openCreatePullRequestDialog();
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey)
        .branchName,
    ).toBe("main");
    expect(selectActiveBranchPullRequest(store.getState())?.number).toBe(912);

    // 2. Newly created PR keeps local branchName === "main".
    returnExisting = false;
    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("Renamed upstream PR");
    expect(await store.getState().submitCreatePullRequest()).toBe(true);
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey)
        .branchName,
    ).toBe("main");
    expect(selectActiveBranchPullRequest(store.getState())?.number).toBe(912);
  });

  test("loads review threads and check logs strictly on demand, caches per PR, and invalidates on manual forceRefresh", async () => {
    const store = createPullRequestStore();
    const pr = makePr({
      number: 204,
      checksState: "failing",
      checks: [
        {
          name: "unit-tests",
          workflowName: "CI",
          status: "failure",
          group: "attention",
          description: "Failed",
          detailsUrl: "https://github.com/Buktal/pamu/actions/runs/555/job/777",
          isRequired: true,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const failingCheck = pr.checks[0];
    if (!failingCheck) throw new Error("expected check fixture");

    let reviewThreadCalls = 0;
    let checkLogCalls = 0;

    installTestTransports({
      agent: {
        getBranchPullRequestStatus: async () =>
          makeBranchStatus({ pullRequest: pr }),
        listPullRequestLinkedThreads: async () => [],
        listPullRequestReviewThreads: async () => {
          reviewThreadCalls += 1;
          return {
            threads: [
              {
                id: "PRRT_1",
                path: "src/app.ts",
                line: 42,
                originalLine: 42,
                isResolved: false,
                isOutdated: false,
                comments: [
                  {
                    id: "PRRC_1",
                    authorLogin: "alice",
                    authorName: "Alice",
                    body: `Pass #${reviewThreadCalls}`,
                    url: "https://github.com/Buktal/pamu/pull/204#discussion_r1",
                    createdAt: "2026-12-03T10:00:00Z",
                  },
                ],
              },
            ],
            totalUnresolvedCount: 1,
            truncated: false,
            fetchedAt: 1_700_000_000_000,
          };
        },
        getPullRequestCheckLog: async () => {
          checkLogCalls += 1;
          return {
            available: true,
            unavailableReason: null,
            message: null,
            excerpt: `error line #${checkLogCalls}`,
            truncated: true,
            totalLines: 320,
            runId: 555,
            jobId: 777,
            fetchedAt: 1_700_000_000_000,
          };
        },
      },
    });

    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "thread-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    // Background branch refresh must NOT eagerly fetch review threads or check logs.
    await store.getState().refreshBranchStatus();
    expect(reviewThreadCalls).toBe(0);
    expect(checkLogCalls).toBe(0);

    // Opening the status popover triggers on-demand review thread load, cached on repeat calls.
    store.getState().setStatusPopoverOpen(true);
    await store.getState().loadReviewThreads(pr);
    expect(reviewThreadCalls).toBe(1);
    expect(
      getPullRequestReviewThreadsSlice(store.getState().reviewThreadsByPr, pr)
        .result?.threads[0]?.comments[0]?.body,
    ).toBe("Pass #1");

    // Expanding a failing check triggers on-demand check log load, cached on repeat calls.
    await store.getState().loadCheckLog(pr, failingCheck);
    await store.getState().loadCheckLog(pr, failingCheck);
    expect(checkLogCalls).toBe(1);
    expect(
      getPullRequestCheckLogSlice(
        store.getState().checkLogsByKey,
        pr,
        failingCheck,
      ).result?.excerpt,
    ).toBe("error line #1");

    // Manual forceRefresh while popover is open invalidates check logs and refreshes visible review threads.
    await store.getState().refreshBranchStatus({ forceRefresh: true });
    expect(
      getPullRequestCheckLogSlice(
        store.getState().checkLogsByKey,
        pr,
        failingCheck,
      ).loaded,
    ).toBe(false);
    await store.getState().loadReviewThreads(pr);
    expect(reviewThreadCalls).toBe(2);
    expect(
      getPullRequestReviewThreadsSlice(store.getState().reviewThreadsByPr, pr)
        .result?.threads[0]?.comments[0]?.body,
    ).toBe("Pass #2");

    await store.getState().loadCheckLog(pr, failingCheck);
    expect(checkLogCalls).toBe(2);

    // Manual forceRefresh while popover is closed invalidates caches without eagerly fetching in background.
    store.getState().setStatusPopoverOpen(false);
    await store.getState().refreshBranchStatus({ forceRefresh: true });
    expect(
      getPullRequestReviewThreadsSlice(store.getState().reviewThreadsByPr, pr)
        .loaded,
    ).toBe(false);
    expect(
      getPullRequestCheckLogSlice(
        store.getState().checkLogsByKey,
        pr,
        failingCheck,
      ).loaded,
    ).toBe(false);
    expect(reviewThreadCalls).toBe(2);
    expect(checkLogCalls).toBe(2);
  });

  test("monotonic generation counter prevents pre-invalidation in-flight fetches from overwriting newer responses", async () => {
    const pr = makePr({ number: 188 });
    const failingCheck = {
      name: "test-suite",
      workflowName: "CI",
      status: "failure" as const,
      group: "attention" as const,
      description: "Failed",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/999",
      isRequired: true,
      startedAt: null,
      completedAt: null,
    };
    const staleThreads = createDeferred<{
      threads: [];
      truncated: boolean;
    }>();
    const freshThreads = createDeferred<{
      threads: Array<{
        id: string;
        path: string;
        line: number;
        originalLine: number;
        isResolved: boolean;
        isOutdated: boolean;
        comments: Array<{
          id: string;
          authorLogin: string;
          authorName: string | null;
          body: string;
          url: string;
          createdAt: string;
        }>;
      }>;
      truncated: boolean;
    }>();
    const staleLog = createDeferred<{
      available: boolean;
      unavailableReason: null;
      message: null;
      excerpt: string;
      truncated: boolean;
      totalLines: number;
      runId: number;
      jobId: number;
      fetchedAt: number;
    }>();
    const freshLog = createDeferred<{
      available: boolean;
      unavailableReason: null;
      message: null;
      excerpt: string;
      truncated: boolean;
      totalLines: number;
      runId: number;
      jobId: number;
      fetchedAt: number;
    }>();

    let threadAttempt = 0;
    let logAttempt = 0;
    const store = createPullRequestStore();
    installPrTransport({
      listPullRequestReviewThreads: async () => {
        threadAttempt += 1;
        const result =
          threadAttempt === 1
            ? await staleThreads.promise
            : await freshThreads.promise;
        return {
          ...result,
          totalUnresolvedCount: result.threads.length,
          fetchedAt: 1,
        };
      },
      getPullRequestCheckLog: async () => {
        logAttempt += 1;
        return logAttempt === 1 ? staleLog.promise : freshLog.promise;
      },
    });

    const p1Threads = store.getState().loadReviewThreads(pr);
    const p1Log = store.getState().loadCheckLog(pr, failingCheck);
    // Allow p1Log to acquire its semaphore permit and enter transport before invalidation.
    await Promise.resolve();
    await Promise.resolve();
    expect(logAttempt).toBe(1);

    // Invalidating deletes map entries while attempt #1 is still in flight.
    store.getState().invalidatePullRequestFeedback(pr);

    const p2Threads = store.getState().loadReviewThreads(pr);
    const p2Log = store.getState().loadCheckLog(pr, failingCheck);

    freshThreads.resolve({
      threads: [
        {
          id: "PRRT_fresh",
          path: "src/fresh.ts",
          line: 10,
          originalLine: 10,
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "PRRC_fresh",
              authorLogin: "reviewer",
              authorName: "Reviewer",
              body: "Fresh comment",
              url: "https://github.com/Buktal/pamu/pull/188#r1",
              createdAt: "2026-12-04T00:00:00Z",
            },
          ],
        },
      ],
      truncated: false,
    });
    freshLog.resolve({
      available: true,
      unavailableReason: null,
      message: null,
      excerpt: "fresh log",
      truncated: false,
      totalLines: 1,
      runId: 2,
      jobId: 2,
      fetchedAt: 2,
    });
    await Promise.all([p2Threads, p2Log]);

    // Stale attempt #1 settles AFTER attempt #2 and must be ignored.
    staleThreads.resolve({ threads: [], truncated: false });
    staleLog.resolve({
      available: true,
      unavailableReason: null,
      message: null,
      excerpt: "stale log",
      truncated: false,
      totalLines: 1,
      runId: 1,
      jobId: 1,
      fetchedAt: 1,
    });
    await Promise.all([p1Threads, p1Log]);

    expect(
      getPullRequestReviewThreadsSlice(store.getState().reviewThreadsByPr, pr)
        .result?.threads[0]?.comments[0]?.body,
    ).toBe("Fresh comment");
    expect(
      getPullRequestCheckLogSlice(
        store.getState().checkLogsByKey,
        pr,
        failingCheck,
      ).result?.excerpt,
    ).toBe("fresh log");
  });

  test("branchChanged clears statusGenByRoot and linkedThreadsGenByRoot so stale responses are ignored", async () => {
    const staleStatus = createDeferred<BranchPullRequestStatus>();
    const staleLinked = createDeferred<PullRequestLinkedThread[]>();
    const store = createPullRequestStore();
    installPrTransport({
      getBranchPullRequestStatus: () => staleStatus.promise,
      listPullRequestLinkedThreads: () => staleLinked.promise,
    });

    const rootKey = buildExecutionRootKey("ws-1", null);
    store.getState().syncExecutionRoot({
      rootKey,
      workspaceId: "ws-1",
      worktreePath: null,
      branchName: "main",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    const pStatus = store
      .getState()
      .refreshBranchStatus({ forceRefresh: true });
    const pLinked = store.getState().loadLinkedThreads(makePr({ number: 7 }));

    // Switching branch resets the slice and clears in-flight generation entries.
    store.getState().syncExecutionRoot({
      rootKey,
      workspaceId: "ws-1",
      worktreePath: null,
      branchName: "feat/new",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    staleStatus.resolve({
      available: true,
      unavailableReason: null,
      message: null,
      forgeKind: "github",
      host: "github.com",
      repositoryKey: "Buktal/pamu",
      currentBranch: "main",
      pullRequest: makePr({ number: 7, headBranch: "main" }),
      compareUrl: null,
      fromCache: false,
      retryAfterMs: null,
    });
    staleLinked.resolve([
      {
        threadId: "old-thread",
        workspaceId: "ws-1",
        threadTitle: "Old main thread",
        archived: false,
        worktreePath: null,
        worktreeBranch: null,
        source: "created",
        linkedAt: 1,
        updatedAt: 1,
      },
    ]);
    await Promise.all([pStatus, pLinked]);

    const slice = getExecutionRootPullRequestSlice(
      store.getState().byRoot,
      rootKey,
    );
    expect(slice.branchName).toBe("feat/new");
    expect(slice.status).toBeNull();
    expect(slice.linkedThreads).toEqual([]);
  });

  test("evicts paired in-flight review-thread entry on LRU eviction and guards finally by promise identity", async () => {
    const deferreds = new Map<
      string,
      ReturnType<typeof createDeferred<PullRequestReviewThreadsResult>>
    >();
    const store = createPullRequestStore();
    let callIdx = 0;
    installPrTransport({
      listPullRequestReviewThreads: (req) => {
        callIdx += 1;
        const key = `${req.prNumber}:${callIdx}`;
        const d = createDeferred<PullRequestReviewThreadsResult>();
        deferreds.set(key, d);
        return d.promise;
      },
    });

    const pr1 = makePr({ number: 1, headBranch: "feat/1" });
    const firstP = store.getState().loadReviewThreads(pr1);
    // Evict pr1 while its first request is still in flight.
    const evictCount = MAX_CACHED_PR_REVIEW_THREADS + 2;
    for (let n = 2; n <= evictCount; n += 1) {
      const prN = makePr({ number: n, headBranch: `feat/${n}` });
      const p = store.getState().loadReviewThreads(prN);
      deferreds.get(`${n}:${callIdx}`)?.resolve({
        threads: [],
        truncated: false,
        totalUnresolvedCount: 0,
        fetchedAt: n,
      });
      await p;
    }

    // Re-requesting evicted pr1 must start a fresh request rather than reusing the evicted in-flight promise.
    const secondP = store.getState().loadReviewThreads(pr1);
    expect(callIdx).toBe(evictCount + 1);

    // Resolving the evicted first request must not delete or clobber the newer in-flight entry for pr1.
    deferreds.get("1:1")?.resolve({
      threads: [],
      truncated: false,
      totalUnresolvedCount: 0,
      fetchedAt: 1,
    });
    await firstP;
    deferreds.get(`1:${evictCount + 1}`)?.resolve({
      threads: [
        {
          id: "rt-fresh",
          path: "src/a.ts",
          line: 1,
          originalLine: 1,
          isResolved: false,
          isOutdated: false,
          comments: [],
        },
      ],
      truncated: false,
      totalUnresolvedCount: 1,
      fetchedAt: 21,
    });
    const freshResult = await secondP;
    expect(freshResult?.threads[0]?.id).toBe("rt-fresh");
  });

  test("round6: stale branch rejection cannot overwrite new branch after root switch round-trip", async () => {
    const staleBranch = createDeferred<BranchPullRequestStatus>();
    const newBranch = createDeferred<BranchPullRequestStatus>();
    let callCount = 0;
    installPrTransport({
      getBranchPullRequestStatus: () => {
        callCount += 1;
        return callCount === 1 ? staleBranch.promise : newBranch.promise;
      },
    });
    const store = createPullRequestStore();
    const rootA = buildExecutionRootKey("ws-a", null);
    const rootB = buildExecutionRootKey("ws-b", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-a",
      worktreePath: null,
      rootKey: rootA,
      branchName: "feat/old",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    const pOld = store.getState().refreshBranchStatus({ forceRefresh: true });
    store.getState().syncExecutionRoot({
      workspaceId: "ws-b",
      worktreePath: null,
      rootKey: rootB,
      branchName: "main",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    store.getState().syncExecutionRoot({
      workspaceId: "ws-a",
      worktreePath: null,
      rootKey: rootA,
      branchName: "feat/new",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    staleBranch.reject(new Error("stale branch boom"));
    await pOld;
    const slice = getExecutionRootPullRequestSlice(
      store.getState().byRoot,
      rootA,
    );
    expect(slice.branchName).toBe("feat/new");
    expect(slice.error).toBeNull();
  });

  test("round9: selectLinkedThreadsForPullRequest drops stale cross-PR threads and read-only threads disable dispatch", async () => {
    const { selectLinkedThreadsForPullRequest } = await import(
      "@/features/workspace/pull-requests/pullRequestStoreState"
    );
    const { resolveAgentDispatchAvailability } = await import(
      "@/features/workspace/pull-requests/pullRequestAgentActions"
    );
    const prA = makePr({ number: 10 });
    const prB = makePr({ number: 11 });
    const slice = {
      branchName: "feat/a",
      status: null,
      loading: false,
      refreshing: false,
      error: null,
      lastFetchedAt: null,
      linkedThreads: [
        {
          threadId: "t-a",
          threadTitle: "Chat A",
          workspaceId: "ws-1",
          worktreePath: null,
          worktreeBranch: null,
          source: "created" as const,
          linkedAt: 1,
          updatedAt: 1,
          archived: false,
        },
      ],
      linkedThreadsKey: `${prA.host}|${prA.repositoryKey}|${prA.number}`,
      linkedThreadsLoading: false,
      linkedThreadsError: null,
    };
    expect(selectLinkedThreadsForPullRequest(slice, prA)).toHaveLength(1);
    expect(selectLinkedThreadsForPullRequest(slice, prB)).toEqual([]);
    expect(
      resolveAgentDispatchAvailability({
        activeThreadId: "t-ro",
        activeThreadBusy: false,
        threadWritable: false,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledReadOnly",
    });
  });

  test("round11: switching PR on same root clears stale linkedThreads during loading and on fetch failure", async () => {
    const prA = makePr({ number: 101 });
    const prB = makePr({ number: 102 });
    const rootKey = buildExecutionRootKey("ws-1", null);
    let rejectPrB!: (error: Error) => void;
    installTestTransports({
      agent: {
        listPullRequestLinkedThreads: async (req) => {
          if (req.prNumber === 101) {
            return [
              {
                threadId: "t-101",
                threadTitle: "Thread for 101",
                workspaceId: "ws-1",
                worktreePath: null,
                worktreeBranch: null,
                source: "created",
                linkedAt: 1,
                updatedAt: 1,
                archived: false,
              },
            ];
          }
          return new Promise((_, reject) => {
            rejectPrB = reject;
          });
        },
      },
    });
    const store = createPullRequestStore();
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/switch",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().loadLinkedThreads(prA);
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey)
        .linkedThreads,
    ).toHaveLength(1);

    const pendingB = store.getState().loadLinkedThreads(prB);
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey)
        .linkedThreads,
    ).toEqual([]);
    rejectPrB(new Error("network down"));
    await pendingB;
    expect(
      getExecutionRootPullRequestSlice(store.getState().byRoot, rootKey)
        .linkedThreads,
    ).toEqual([]);
  });

  test("round13: marks queued check logs as loading synchronously and enforces shared Semaphore(3)", async () => {
    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let peak = 0;
    installTestTransports({
      agent: {
        getPullRequestCheckLog: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          inFlight -= 1;
          return {
            available: true,
            unavailableReason: null,
            message: null,
            excerpt: "ok",
            truncated: false,
            totalLines: 1,
            runId: 1,
            jobId: 1,
            fetchedAt: 1,
          };
        },
      },
    });
    const store = createPullRequestStore();
    const pr = makePr({ number: 55 });
    const checks = Array.from({ length: 5 }, (_, idx) => ({
      name: `ci-${idx}`,
      workflowName: "CI",
      status: "failure" as const,
      group: "attention" as const,
      description: null,
      detailsUrl: null,
      isRequired: false,
      startedAt: null,
      completedAt: null,
    }));

    const pending = checks.map((check) =>
      store.getState().loadCheckLog(pr, check, { forceRefresh: true }),
    );
    // All 5 slices (including queued 4th and 5th) must immediately report loading: true.
    for (const check of checks) {
      const logKey = buildPullRequestCheckLogKey(pr, check);
      expect(store.getState().checkLogsByKey[logKey]?.loading).toBe(true);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(peak).toBe(3);
    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await Promise.all(pending);
    expect(peak).toBeLessThanOrEqual(3);
  });

  test("forwards forgeKind on GitLab review-thread and check-log requests and preserves forgeKind after MR creation", async () => {
    const capturedReviewReqs: Array<{ forgeKind?: string | null }> = [];
    const capturedLogReqs: Array<{ forgeKind?: string | null }> = [];
    const gitlabMr = makePr({
      forgeKind: "gitlab",
      host: "git.corp.example:8443",
      repositoryKey: "team/platform/api",
      number: 19,
      url: "https://git.corp.example:8443/team/platform/api/-/merge_requests/19",
    });

    installPrTransport({
      preparePullRequest: async () =>
        makePrepare({
          forgeKind: "gitlab",
          host: "git.corp.example:8443",
          repositoryKey: "team/platform/api",
        }),
      createPullRequest: async () => ({
        outcome: "created",
        pullRequest: gitlabMr,
      }),
      listPullRequestReviewThreads: async (req) => {
        capturedReviewReqs.push({ forgeKind: req.forgeKind });
        return {
          threads: [],
          totalUnresolvedCount: 0,
          truncated: false,
          fetchedAt: 1_700_000_000_000,
        };
      },
      getPullRequestCheckLog: async (req) => {
        capturedLogReqs.push({ forgeKind: req.forgeKind });
        return {
          available: true,
          unavailableReason: null,
          message: null,
          excerpt: "gitlab job log",
          truncated: false,
          totalLines: 1,
          runId: null,
          jobId: 802,
          fetchedAt: 1_700_000_000_000,
        };
      },
    });

    const store = createPullRequestStore();
    const rootKey = buildExecutionRootKey("ws-gitlab", null);
    store.getState().syncExecutionRoot({
      workspaceId: "ws-gitlab",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "t-gitlab",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    await store.getState().openCreatePullRequestDialog();
    expect(await store.getState().submitCreatePullRequest()).toBe(true);
    const slice = getExecutionRootPullRequestSlice(
      store.getState().byRoot,
      rootKey,
    );
    expect(slice.status?.forgeKind).toBe("gitlab");
    expect(slice.status?.pullRequest?.forgeKind).toBe("gitlab");

    await store.getState().loadReviewThreads(gitlabMr);
    await store.getState().loadCheckLog(gitlabMr, {
      name: "integration-job",
      workflowName: "downstream-test",
      status: "failure",
      group: "attention",
      description: null,
      detailsUrl: "https://git.corp.example:8443/team/platform/api/-/jobs/802",
      isRequired: true,
      startedAt: null,
      completedAt: null,
    });

    expect(capturedReviewReqs).toEqual([{ forgeKind: "gitlab" }]);
    expect(capturedLogReqs).toEqual([{ forgeKind: "gitlab" }]);
  });

  test("allows one-click pushAndCreatePullRequest when branch is already pushed with aheadCount > 0", async () => {
    let pushed = false;
    let pushCalls = 0;
    let createCalls = 0;

    installTestTransports({
      agent: {
        preparePullRequest: async () =>
          makePrepare({
            branchPushed: true,
            aheadCount: pushed ? 0 : 2,
            headBranch: "feat/ahead-pr",
            pushRemoteName: "origin",
            targetRemoteName: "origin",
            defaultBaseBranch: "main",
          }),
        previewGitPush: async () => ({
          available: true,
          failureKind: null,
          message: null,
          localBranch: "feat/ahead-pr",
          remoteName: "origin",
          remoteUrl: "https://github.com/org/repo.git",
          targetBranch: "feat/ahead-pr",
          upstreamBranch: "origin/feat/ahead-pr",
          setUpstream: false,
          isDefaultBranch: false,
          defaultBranch: "main",
          availableRemotes: ["origin"],
          aheadCount: 2,
          behindCount: 0,
          commits: [],
          commitsTruncated: false,
          dirty: false,
          forgeKind: "github",
        }),
        pushGitBranch: async () => {
          pushCalls += 1;
          pushed = true;
          return {
            ok: true,
            operationId: "op-ahead-push",
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/org/repo.git",
            localBranch: "feat/ahead-pr",
            targetBranch: "feat/ahead-pr",
            upstreamBranch: "origin/feat/ahead-pr",
            setUpstream: false,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: {} as never,
          };
        },
        createPullRequest: async (req) => {
          createCalls += 1;
          return {
            outcome: "created",
            pullRequest: makePr({
              number: 512,
              title: req.title,
              headBranch: "feat/ahead-pr",
              baseBranch: req.baseBranch,
            }),
          };
        },
        listPullRequestLinkedThreads: async () => [],
      },
    });

    const store = createPullRequestStore();
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-1", null),
      branchName: "feat/ahead-pr",
      threadId: null,
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    await store.getState().openCreatePullRequestDialog();
    store.getState().setTitle("Ship latest ahead commits");

    const ok = await store.getState().pushAndCreatePullRequest();
    expect(ok).toBe(true);
    expect(pushCalls).toBe(1);
    expect(createCalls).toBe(1);
    expect(store.getState().createResult?.pullRequest.number).toBe(512);
  });
});
