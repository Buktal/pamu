/**
 * Per-ExecutionRoot Zustand store managing branch Pull Request status snapshots,
 * 60-second visibility cooldown throttling with explicit `forceRefresh`, pre-flight PR
 * preparation, duplicate-safe PR creation, reverse linked-thread lookups, and popover/dialog state.
 */
import {
  type BranchPullRequestStatus,
  PR_CACHE_TTL_MS,
  type PullRequestCheck,
  type PullRequestCheckLogResult,
  type PullRequestReviewThreadsResult,
  type PullRequestSnapshot,
  type ThreadPullRequestLink,
} from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  getBranchPullRequestStatus,
  getPullRequestCheckLog,
  listPullRequestLinkedThreads,
  listPullRequestReviewThreads,
  listThreadPullRequests,
} from "@/agent/client";
import { formatCommandFailureParts } from "@/i18n";
import { normalizeWorktreePath } from "@/lib/executionRoot";
import { upsertLruRecord } from "@/lib/utils";
import { createPullRequestDialogActions } from "./pullRequestDialogActions";
import {
  buildLinkedThreadsKey,
  buildPullRequestCheckLogKey,
  EMPTY_CHECK_LOG_SLICE,
  EMPTY_DIALOG_STATE,
  EMPTY_REVIEW_THREADS_SLICE,
  EMPTY_ROOT_SLICE,
  EMPTY_THREAD_LINKS_SLICE,
  type ExecutionRootPullRequestSlice,
  getExecutionRootPullRequestSlice,
  INITIAL_PR_DATA_STATE,
  MAX_CACHED_PR_CHECK_LOGS,
  MAX_CACHED_PR_REVIEW_THREADS,
  MAX_CACHED_PR_ROOTS,
  MAX_CACHED_PR_THREADS,
  type PullRequestCheckLogSlice,
  type PullRequestReviewThreadsSlice,
  type PullRequestStoreOptions,
  type PullRequestStoreState,
  type SyncExecutionRootParams,
  type ThreadPullRequestLinksSlice,
} from "./pullRequestStoreState";

export {
  buildPullRequestCheckLogKey,
  type ExecutionRootPullRequestSlice,
  getExecutionRootPullRequestSlice,
  getPullRequestCheckLogSlice,
  getPullRequestReviewThreadsSlice,
  getThreadPullRequestLinksSlice,
  MAX_CACHED_PR_THREADS,
  type PullRequestCheckLogSlice,
  type PullRequestStoreOptions,
  type PullRequestStoreState,
  selectActiveBranchPullRequest,
} from "./pullRequestStoreState";

interface PullRequestRuntimeContext {
  set: StoreApi<PullRequestStoreState>["setState"];
  get: StoreApi<PullRequestStoreState>["getState"];
  clock: () => number;
  gens: {
    activeRoot: number;
    dialogSession: number;
    prepare: number;
    pushCancel: number;
  };
  statusGenByRoot: Map<string, number>;
  linkedThreadsGenByRoot: Map<string, number>;
  threadLinksGenByThread: Map<string, number>;
  reviewThreadsGenByPr: Map<string, number>;
  checkLogGenByKey: Map<string, number>;
  reviewThreadsInFlightByPr: Map<
    string,
    Promise<PullRequestReviewThreadsResult | null>
  >;
  checkLogInFlightByKey: Map<string, Promise<PullRequestCheckLogResult | null>>;
}

// Returns whether an execution-root PR slice is still within its refresh/backoff cooldown window.
function isWithinRefreshCooldown(
  slice: ExecutionRootPullRequestSlice,
  branchName: string,
  nowMs: number,
): boolean {
  if (slice.branchName !== branchName || slice.lastFetchedAt === null) {
    return false;
  }
  const cooldownMs = Math.max(PR_CACHE_TTL_MS, slice.status?.retryAfterMs ?? 0);
  return nowMs - slice.lastFetchedAt < cooldownMs;
}

// Prunes generation-counter entries evicted from a bounded LRU cache map while protecting `activeKey`.
function pruneGenMap(
  genMap: Map<string, number>,
  retained: Readonly<Record<string, unknown>>,
  activeKey: string | null,
): void {
  for (const key of genMap.keys()) {
    if (key !== activeKey && retained[key] === undefined) {
      genMap.delete(key);
    }
  }
}

// Updates one per-thread linked-PR slice inside the bounded 64-thread LRU map.
function patchThreadLinksSlice(
  ctx: PullRequestRuntimeContext,
  threadId: string,
  updater: (prev: ThreadPullRequestLinksSlice) => ThreadPullRequestLinksSlice,
): ThreadPullRequestLinksSlice {
  const prev =
    ctx.get().threadLinksByThreadId[threadId] ?? EMPTY_THREAD_LINKS_SLICE;
  const next = updater(prev);
  ctx.set((state) => {
    const updated = upsertLruRecord(
      state.threadLinksByThreadId,
      state.threadLinksOrder,
      threadId,
      next,
      state.activeThreadId,
      MAX_CACHED_PR_THREADS,
    );
    pruneGenMap(
      ctx.threadLinksGenByThread,
      updated.record,
      state.activeThreadId,
    );
    return {
      threadLinksByThreadId: updated.record,
      threadLinksOrder: updated.order,
    };
  });
  return next;
}

// Updates one execution-root slice inside the bounded LRU map.
function patchRootSlice(
  ctx: PullRequestRuntimeContext,
  rootKey: string,
  updater: (
    prev: ExecutionRootPullRequestSlice,
  ) => ExecutionRootPullRequestSlice,
): ExecutionRootPullRequestSlice {
  const prev = ctx.get().byRoot[rootKey] ?? EMPTY_ROOT_SLICE;
  const next = updater(prev);
  ctx.set((state) => {
    const updated = upsertLruRecord(
      state.byRoot,
      state.rootOrder,
      rootKey,
      next,
      state.activeRootKey,
      MAX_CACHED_PR_ROOTS,
    );
    pruneGenMap(ctx.statusGenByRoot, updated.record, state.activeRootKey);
    pruneGenMap(
      ctx.linkedThreadsGenByRoot,
      updated.record,
      state.activeRootKey,
    );
    return {
      byRoot: updated.record,
      rootOrder: updated.order,
    };
  });
  return next;
}

// Syncs active ExecutionRoot, branch, and thread context while preserving per-root cache isolation.
function executeSyncExecutionRoot(
  ctx: PullRequestRuntimeContext,
  params: SyncExecutionRootParams,
): void {
  const current = ctx.get();
  const normalizedWt = normalizeWorktreePath(params.worktreePath);
  const rootChanged = current.activeRootKey !== params.rootKey;
  const branchChanged =
    !rootChanged && current.activeBranch !== params.branchName;

  if (rootChanged) {
    ctx.gens.activeRoot += 1;
    ctx.gens.dialogSession += 1;
    ctx.gens.prepare += 1;

    ctx.set({
      activeRootKey: params.rootKey,
      activeWorkspaceId: params.workspaceId,
      activeWorktreePath: normalizedWt,
      activeBranch: params.branchName,
      activeThreadId: params.threadId,
      gitAvailable: params.gitAvailable,
      hasRemotes: params.hasRemotes,
      detachedHead: params.detachedHead,
      statusPopoverOpen: false,
      ...EMPTY_DIALOG_STATE,
    });
    return;
  }

  if (branchChanged && params.rootKey) {
    ctx.gens.activeRoot += 1;
    ctx.gens.dialogSession += 1;
    ctx.gens.prepare += 1;
    patchRootSlice(ctx, params.rootKey, () => ({
      ...EMPTY_ROOT_SLICE,
      branchName: params.branchName,
    }));
    ctx.set({
      activeWorkspaceId: params.workspaceId,
      activeWorktreePath: normalizedWt,
      activeBranch: params.branchName,
      activeThreadId: params.threadId,
      gitAvailable: params.gitAvailable,
      hasRemotes: params.hasRemotes,
      detachedHead: params.detachedHead,
      statusPopoverOpen: false,
      ...EMPTY_DIALOG_STATE,
    });
    return;
  }

  if (
    current.activeThreadId !== params.threadId ||
    current.gitAvailable !== params.gitAvailable ||
    current.hasRemotes !== params.hasRemotes ||
    current.detachedHead !== params.detachedHead
  ) {
    ctx.set({
      activeWorkspaceId: params.workspaceId,
      activeWorktreePath: normalizedWt,
      activeThreadId: params.threadId,
      gitAvailable: params.gitAvailable,
      hasRemotes: params.hasRemotes,
      detachedHead: params.detachedHead,
    });
  }
}

// Fetches current branch PR status with 60-second cooldown throttling unless `forceRefresh` is true.
async function executeRefreshBranchStatus(
  ctx: PullRequestRuntimeContext,
  options?: { forceRefresh?: boolean },
): Promise<BranchPullRequestStatus | null> {
  const forceRefresh = options?.forceRefresh ?? false;
  const state = ctx.get();
  const {
    activeRootKey: rootKey,
    activeWorkspaceId: workspaceId,
    activeBranch: branchName,
  } = state;
  if (
    !rootKey ||
    !workspaceId ||
    !state.gitAvailable ||
    !state.hasRemotes ||
    state.detachedHead ||
    !branchName
  ) {
    return null;
  }

  const existingSlice = getExecutionRootPullRequestSlice(state.byRoot, rootKey);
  if (
    !forceRefresh &&
    isWithinRefreshCooldown(existingSlice, branchName, ctx.clock())
  ) {
    return existingSlice.status;
  }

  const nextGen = (ctx.statusGenByRoot.get(rootKey) ?? 0) + 1;
  ctx.statusGenByRoot.set(rootKey, nextGen);
  const expectedRootGen = ctx.gens.activeRoot;
  patchRootSlice(ctx, rootKey, (prev) => ({
    ...prev,
    branchName,
    loading: prev.status === null,
    refreshing: prev.status !== null,
    error: null,
  }));

  try {
    const result = await getBranchPullRequestStatus({
      workspaceId,
      worktreePath: state.activeWorktreePath,
      threadId: state.activeThreadId,
      forceRefresh,
    });
    if (ctx.statusGenByRoot.get(rootKey) !== nextGen) return null;
    const latest = ctx.get();
    if (
      latest.activeRootKey === rootKey &&
      latest.activeBranch !== branchName
    ) {
      return null;
    }

    patchRootSlice(ctx, rootKey, (prev) => ({
      ...prev,
      branchName,
      status: result,
      loading: false,
      refreshing: false,
      error: null,
      lastFetchedAt: ctx.clock(),
    }));

    if (
      latest.activeRootKey === rootKey &&
      ctx.gens.activeRoot === expectedRootGen
    ) {
      if (forceRefresh && result.pullRequest) {
        executeInvalidatePullRequestFeedback(ctx, result.pullRequest);
      }
      if (result.pullRequest && latest.statusPopoverOpen) {
        void ctx.get().loadLinkedThreads(result.pullRequest);
        void ctx.get().loadReviewThreads(result.pullRequest, { forceRefresh });
      }
      if (result.pullRequest && state.activeThreadId) {
        void ctx.get().loadThreadPullRequests(state.activeThreadId, {
          silent: true,
        });
      }
    }
    return result;
  } catch (error) {
    if (ctx.statusGenByRoot.get(rootKey) !== nextGen) return null;
    const parts = formatCommandFailureParts(error);
    patchRootSlice(ctx, rootKey, (prev) => ({
      ...prev,
      loading: false,
      refreshing: false,
      error: parts.message,
    }));
    return null;
  }
}

// Reverse-looks up all non-deleted local threads associated with the given (or active) PR.
async function executeLoadLinkedThreads(
  ctx: PullRequestRuntimeContext,
  explicitPr?: PullRequestSnapshot | null,
) {
  const state = ctx.get();
  const rootKey = state.activeRootKey;
  if (!rootKey) return [];

  const slice = getExecutionRootPullRequestSlice(state.byRoot, rootKey);
  const pr = explicitPr ?? slice.status?.pullRequest ?? null;
  if (!pr) return [];

  const prKey = buildLinkedThreadsKey(pr);
  const nextGen = (ctx.linkedThreadsGenByRoot.get(rootKey) ?? 0) + 1;
  ctx.linkedThreadsGenByRoot.set(rootKey, nextGen);

  patchRootSlice(ctx, rootKey, (prev) => ({
    ...prev,
    linkedThreadsKey: prKey,
    linkedThreadsLoading: true,
    linkedThreadsError: null,
  }));

  try {
    const threads = await listPullRequestLinkedThreads({
      workspaceId: state.activeWorkspaceId,
      host: pr.host,
      repositoryKey: pr.repositoryKey,
      prNumber: pr.number,
    });
    if (ctx.linkedThreadsGenByRoot.get(rootKey) !== nextGen) {
      return [];
    }
    patchRootSlice(ctx, rootKey, (prev) => ({
      ...prev,
      linkedThreads: threads,
      linkedThreadsKey: prKey,
      linkedThreadsLoading: false,
      linkedThreadsError: null,
    }));
    return threads;
  } catch (error) {
    if (ctx.linkedThreadsGenByRoot.get(rootKey) !== nextGen) {
      return [];
    }
    const parts = formatCommandFailureParts(error);
    patchRootSlice(ctx, rootKey, (prev) => ({
      ...prev,
      linkedThreadsLoading: false,
      linkedThreadsError: parts.message,
    }));
    return [];
  }
}

// Lists all persisted pull requests associated with one local thread (`pr_list_thread_links`).
async function executeLoadThreadPullRequests(
  ctx: PullRequestRuntimeContext,
  threadId: string,
  options?: { silent?: boolean },
): Promise<ThreadPullRequestLink[]> {
  const trimmed = threadId.trim();
  if (!trimmed) return [];
  const nextGen = (ctx.threadLinksGenByThread.get(trimmed) ?? 0) + 1;
  ctx.threadLinksGenByThread.set(trimmed, nextGen);

  if (!options?.silent) {
    patchThreadLinksSlice(ctx, trimmed, (prev) => ({
      ...prev,
      loading: true,
      error: null,
    }));
  }

  try {
    const items = await listThreadPullRequests(trimmed);
    if (ctx.threadLinksGenByThread.get(trimmed) !== nextGen) {
      return [];
    }
    patchThreadLinksSlice(ctx, trimmed, () => ({
      items,
      loading: false,
      error: null,
      loaded: true,
    }));
    return items;
  } catch (error) {
    if (ctx.threadLinksGenByThread.get(trimmed) !== nextGen) {
      return [];
    }
    const parts = formatCommandFailureParts(error);
    patchThreadLinksSlice(ctx, trimmed, (prev) => ({
      ...prev,
      loading: false,
      error: parts.message,
      loaded: true,
    }));
    return [];
  }
}

// Updates one per-PR review-threads slice inside the bounded LRU map.
function patchReviewThreadsSlice(
  ctx: PullRequestRuntimeContext,
  prKey: string,
  updater: (
    prev: PullRequestReviewThreadsSlice,
  ) => PullRequestReviewThreadsSlice,
): PullRequestReviewThreadsSlice {
  const prev = ctx.get().reviewThreadsByPr[prKey] ?? EMPTY_REVIEW_THREADS_SLICE;
  const next = updater(prev);
  ctx.set((state) => {
    const updated = upsertLruRecord(
      state.reviewThreadsByPr,
      state.reviewThreadsOrder,
      prKey,
      next,
      prKey,
      MAX_CACHED_PR_REVIEW_THREADS,
    );
    pruneGenMap(ctx.reviewThreadsGenByPr, updated.record, prKey);
    return {
      reviewThreadsByPr: updated.record,
      reviewThreadsOrder: updated.order,
    };
  });
  return next;
}

// Updates one per-check log slice inside the bounded LRU map.
function patchCheckLogSlice(
  ctx: PullRequestRuntimeContext,
  logKey: string,
  updater: (prev: PullRequestCheckLogSlice) => PullRequestCheckLogSlice,
): PullRequestCheckLogSlice {
  const prev = ctx.get().checkLogsByKey[logKey] ?? EMPTY_CHECK_LOG_SLICE;
  const next = updater(prev);
  ctx.set((state) => {
    const updated = upsertLruRecord(
      state.checkLogsByKey,
      state.checkLogsOrder,
      logKey,
      next,
      logKey,
      MAX_CACHED_PR_CHECK_LOGS,
    );
    pruneGenMap(ctx.checkLogGenByKey, updated.record, logKey);
    return {
      checkLogsByKey: updated.record,
      checkLogsOrder: updated.order,
    };
  });
  return next;
}

// Clears cached review threads and check logs for one PR (used on manual refresh).
function executeInvalidatePullRequestFeedback(
  ctx: PullRequestRuntimeContext,
  pr: PullRequestSnapshot,
): void {
  const prKey = buildLinkedThreadsKey(pr);
  const checkPrefix = `${prKey}|`;
  ctx.reviewThreadsGenByPr.delete(prKey);
  ctx.reviewThreadsInFlightByPr.delete(prKey);
  for (const key of ctx.checkLogGenByKey.keys()) {
    if (key.startsWith(checkPrefix)) {
      ctx.checkLogGenByKey.delete(key);
      ctx.checkLogInFlightByKey.delete(key);
    }
  }
  ctx.set((state) => {
    const nextReviewThreads = { ...state.reviewThreadsByPr };
    delete nextReviewThreads[prKey];
    const nextCheckLogs: Record<string, PullRequestCheckLogSlice> = {};
    for (const [key, value] of Object.entries(state.checkLogsByKey)) {
      if (!key.startsWith(checkPrefix)) {
        nextCheckLogs[key] = value;
      }
    }
    return {
      reviewThreadsByPr: nextReviewThreads,
      reviewThreadsOrder: state.reviewThreadsOrder.filter((k) => k !== prKey),
      checkLogsByKey: nextCheckLogs,
      checkLogsOrder: state.checkLogsOrder.filter(
        (k) => !k.startsWith(checkPrefix),
      ),
    };
  });
}

// Loads unresolved review threads on demand for one PR, reusing cached data unless `forceRefresh`.
async function executeLoadReviewThreads(
  ctx: PullRequestRuntimeContext,
  explicitPr?: PullRequestSnapshot | null,
  options?: { forceRefresh?: boolean },
): Promise<PullRequestReviewThreadsResult | null> {
  const state = ctx.get();
  const slice = getExecutionRootPullRequestSlice(
    state.byRoot,
    state.activeRootKey,
  );
  const pr = explicitPr ?? slice.status?.pullRequest ?? null;
  if (!pr) return null;

  const prKey = buildLinkedThreadsKey(pr);
  const existing = state.reviewThreadsByPr[prKey];
  if (!options?.forceRefresh && existing?.loaded && !existing.error) {
    return existing.result;
  }
  const inFlight = ctx.reviewThreadsInFlightByPr.get(prKey);
  if (!options?.forceRefresh && inFlight) {
    return inFlight;
  }

  const nextGen = (ctx.reviewThreadsGenByPr.get(prKey) ?? 0) + 1;
  ctx.reviewThreadsGenByPr.set(prKey, nextGen);
  patchReviewThreadsSlice(ctx, prKey, (prev) => ({
    ...prev,
    loading: true,
    error: null,
  }));

  const request = (async (): Promise<PullRequestReviewThreadsResult | null> => {
    try {
      const result = await listPullRequestReviewThreads({
        host: pr.host,
        repositoryKey: pr.repositoryKey,
        prNumber: pr.number,
      });
      if (ctx.reviewThreadsGenByPr.get(prKey) !== nextGen) {
        return null;
      }
      patchReviewThreadsSlice(ctx, prKey, () => ({
        result,
        loading: false,
        error: null,
        loaded: true,
      }));
      return result;
    } catch (error) {
      if (ctx.reviewThreadsGenByPr.get(prKey) !== nextGen) {
        return null;
      }
      const parts = formatCommandFailureParts(error);
      patchReviewThreadsSlice(ctx, prKey, (prev) => ({
        ...prev,
        loading: false,
        error: parts.message,
        loaded: true,
      }));
      return null;
    } finally {
      if (ctx.reviewThreadsGenByPr.get(prKey) === nextGen) {
        ctx.reviewThreadsInFlightByPr.delete(prKey);
      }
    }
  })();
  ctx.reviewThreadsInFlightByPr.set(prKey, request);
  return request;
}

// Loads a bounded CI failure log excerpt on demand for one failing check, reusing cached results.
async function executeLoadCheckLog(
  ctx: PullRequestRuntimeContext,
  pr: PullRequestSnapshot,
  check: PullRequestCheck,
  options?: { forceRefresh?: boolean },
): Promise<PullRequestCheckLogResult | null> {
  const logKey = buildPullRequestCheckLogKey(pr, check);
  const existing = ctx.get().checkLogsByKey[logKey];
  if (!options?.forceRefresh && existing?.loaded && !existing.error) {
    return existing.result;
  }
  const inFlight = ctx.checkLogInFlightByKey.get(logKey);
  if (!options?.forceRefresh && inFlight) {
    return inFlight;
  }

  const nextGen = (ctx.checkLogGenByKey.get(logKey) ?? 0) + 1;
  ctx.checkLogGenByKey.set(logKey, nextGen);
  patchCheckLogSlice(ctx, logKey, (prev) => ({
    ...prev,
    loading: true,
    error: null,
  }));

  const request = (async (): Promise<PullRequestCheckLogResult | null> => {
    try {
      const result = await getPullRequestCheckLog({
        host: pr.host,
        repositoryKey: pr.repositoryKey,
        prNumber: pr.number,
        checkName: check.name,
        workflowName: check.workflowName,
        detailsUrl: check.detailsUrl,
      });
      if (ctx.checkLogGenByKey.get(logKey) !== nextGen) {
        return null;
      }
      patchCheckLogSlice(ctx, logKey, () => ({
        result,
        loading: false,
        error: null,
        loaded: true,
      }));
      return result;
    } catch (error) {
      if (ctx.checkLogGenByKey.get(logKey) !== nextGen) {
        return null;
      }
      const parts = formatCommandFailureParts(error);
      patchCheckLogSlice(ctx, logKey, (prev) => ({
        ...prev,
        loading: false,
        error: parts.message,
        loaded: true,
      }));
      return null;
    } finally {
      if (ctx.checkLogGenByKey.get(logKey) === nextGen) {
        ctx.checkLogInFlightByKey.delete(logKey);
      }
    }
  })();
  ctx.checkLogInFlightByKey.set(logKey, request);
  return request;
}

// Creates an isolated per-ExecutionRoot pull-request store with optional clock injection.
export function createPullRequestStore(options: PullRequestStoreOptions = {}) {
  const clock = options.now ?? (() => Date.now());

  const gens = { activeRoot: 0, dialogSession: 0, prepare: 0, pushCancel: 0 };
  const statusGenByRoot = new Map<string, number>();
  const linkedThreadsGenByRoot = new Map<string, number>();
  const threadLinksGenByThread = new Map<string, number>();
  const reviewThreadsGenByPr = new Map<string, number>();
  const checkLogGenByKey = new Map<string, number>();
  const reviewThreadsInFlightByPr = new Map<
    string,
    Promise<PullRequestReviewThreadsResult | null>
  >();
  const checkLogInFlightByKey = new Map<
    string,
    Promise<PullRequestCheckLogResult | null>
  >();

  return createStore<PullRequestStoreState>((set, get) => {
    const ctx: PullRequestRuntimeContext = {
      set,
      get,
      clock,
      gens,
      statusGenByRoot,
      linkedThreadsGenByRoot,
      threadLinksGenByThread,
      reviewThreadsGenByPr,
      checkLogGenByKey,
      reviewThreadsInFlightByPr,
      checkLogInFlightByKey,
    };

    const dialogActions = createPullRequestDialogActions({
      set,
      get,
      clock,
      gens,
      patchRootSlice: (rootKey, updater) =>
        patchRootSlice(ctx, rootKey, updater),
    });

    return {
      ...INITIAL_PR_DATA_STATE,
      ...dialogActions,

      syncExecutionRoot: (params) => executeSyncExecutionRoot(ctx, params),
      refreshBranchStatus: (options) =>
        executeRefreshBranchStatus(ctx, options),
      loadLinkedThreads: (explicitPr) =>
        executeLoadLinkedThreads(ctx, explicitPr),
      loadThreadPullRequests: (threadId, options) =>
        executeLoadThreadPullRequests(ctx, threadId, options),
      loadReviewThreads: (explicitPr, options) =>
        executeLoadReviewThreads(ctx, explicitPr, options),
      loadCheckLog: (pr, check, options) =>
        executeLoadCheckLog(ctx, pr, check, options),
      invalidatePullRequestFeedback: (pr) =>
        executeInvalidatePullRequestFeedback(ctx, pr),
    };
  });
}

/** Singleton per-ExecutionRoot pull-request store coordinated by `ExecutionRootDelivery`. */
export const pullRequestStore = createPullRequestStore();

// React selector hook bound to the shared singleton `pullRequestStore`.
export function usePullRequestStore<T>(
  selector: (state: PullRequestStoreState) => T,
): T {
  return useStore(pullRequestStore, selector);
}
