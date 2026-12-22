/**
 * Per-ExecutionRoot Zustand store managing branch Pull Request status snapshots,
 * 60-second visibility cooldown throttling with explicit `forceRefresh`, pre-flight PR
 * preparation, duplicate-safe PR creation, reverse linked-thread lookups, and popover/dialog state.
 */
import {
  type BranchPullRequestStatus,
  PR_CACHE_TTL_MS,
  type PullRequestSnapshot,
  type ThreadPullRequestLink,
} from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  createPullRequest,
  getBranchPullRequestStatus,
  listPullRequestLinkedThreads,
  listThreadPullRequests,
  preparePullRequest,
} from "@/agent/client";
import { gitWorkflowStore } from "@/features/workspace/git";
import { formatCommandFailureParts } from "@/i18n";
import { normalizeWorktreePath } from "@/lib/executionRoot";
import { upsertLruRecord } from "@/lib/utils";
import { useDialogStore } from "@/state";
import { createPullRequestDialogActions } from "./pullRequestDialogActions";
import {
  buildLinkedThreadsKey,
  EMPTY_DIALOG_STATE,
  EMPTY_ROOT_SLICE,
  EMPTY_THREAD_LINKS_SLICE,
  type ExecutionRootPullRequestSlice,
  getExecutionRootPullRequestSlice,
  INITIAL_PR_DATA_STATE,
  MAX_CACHED_PR_ROOTS,
  MAX_CACHED_PR_THREADS,
  type PullRequestStoreDeps,
  type PullRequestStoreState,
  type PullRequestStoreTransport,
  type SyncExecutionRootParams,
  type ThreadPullRequestLinksSlice,
} from "./pullRequestStoreState";

export {
  type ExecutionRootPullRequestSlice,
  getExecutionRootPullRequestSlice,
  getThreadPullRequestLinksSlice,
  MAX_CACHED_PR_THREADS,
  type PullRequestStoreDeps,
  type PullRequestStoreState,
  type PullRequestStoreTransport,
  type SyncExecutionRootParams,
  type ThreadPullRequestLinksSlice,
} from "./pullRequestStoreState";

const defaultTransport: PullRequestStoreTransport = {
  getBranchPullRequestStatus,
  preparePullRequest,
  createPullRequest,
  listThreadPullRequests,
  listPullRequestLinkedThreads,
};

interface PullRequestRuntimeContext {
  set: StoreApi<PullRequestStoreState>["setState"];
  get: StoreApi<PullRequestStoreState>["getState"];
  transport: PullRequestStoreTransport;
  clock: () => number;
  notifyActivePr?: (pr: PullRequestSnapshot | null) => void;
  gens: {
    activeRoot: number;
    dialogSession: number;
    prepare: number;
  };
  statusGenByRoot: Map<string, number>;
  linkedThreadsGenByRoot: Map<string, number>;
  threadLinksGenByThread: Map<string, number>;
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
    const nextSlice = getExecutionRootPullRequestSlice(
      current.byRoot,
      params.rootKey,
    );
    const matchingPr =
      nextSlice.branchName === params.branchName
        ? (nextSlice.status?.pullRequest ?? null)
        : null;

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
    ctx.notifyActivePr?.(matchingPr);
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
    ctx.notifyActivePr?.(null);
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
    const result = await ctx.transport.getBranchPullRequestStatus({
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
      ctx.notifyActivePr?.(result.pullRequest);
      if (result.pullRequest && latest.statusPopoverOpen) {
        void ctx.get().loadLinkedThreads(result.pullRequest);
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
    const threads = await ctx.transport.listPullRequestLinkedThreads({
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
    const items = await ctx.transport.listThreadPullRequests(trimmed);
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

// Creates an isolated per-ExecutionRoot pull-request store with injectable transport and clock.
export function createPullRequestStore(
  transport: PullRequestStoreTransport = defaultTransport,
  deps: PullRequestStoreDeps = {},
) {
  const clock = deps.now ?? (() => Date.now());
  const notifyActivePr = deps.onActiveBranchPullRequestChange;
  let onPullRequestCreated = deps.onPullRequestCreated;

  const gens = { activeRoot: 0, dialogSession: 0, prepare: 0 };
  const statusGenByRoot = new Map<string, number>();
  const linkedThreadsGenByRoot = new Map<string, number>();
  const threadLinksGenByThread = new Map<string, number>();

  return createStore<PullRequestStoreState>((set, get) => {
    const ctx: PullRequestRuntimeContext = {
      set,
      get,
      transport,
      clock,
      notifyActivePr,
      gens,
      statusGenByRoot,
      linkedThreadsGenByRoot,
      threadLinksGenByThread,
    };

    const dialogActions = createPullRequestDialogActions({
      set,
      get,
      transport,
      clock,
      notifyActivePr,
      getOnPullRequestCreated: () => onPullRequestCreated,
      gens,
      patchRootSlice: (rootKey, updater) =>
        patchRootSlice(ctx, rootKey, updater),
    });

    return {
      ...INITIAL_PR_DATA_STATE,
      ...dialogActions,

      // Attaches host-level notification callbacks without recreating the store.
      setCallbacks: (callbacks) => {
        onPullRequestCreated = callbacks.onPullRequestCreated;
      },

      syncExecutionRoot: (params) => executeSyncExecutionRoot(ctx, params),
      refreshBranchStatus: (options) =>
        executeRefreshBranchStatus(ctx, options),
      loadLinkedThreads: (explicitPr) =>
        executeLoadLinkedThreads(ctx, explicitPr),
      loadThreadPullRequests: (threadId, options) =>
        executeLoadThreadPullRequests(ctx, threadId, options),
    };
  });
}

/** Singleton PR store synchronized with `gitWorkflowStore.setActiveBranchPullRequest`. */
export const pullRequestStore = createPullRequestStore(defaultTransport, {
  onActiveBranchPullRequestChange: (pr) => {
    gitWorkflowStore.getState().setActiveBranchPullRequest(pr);
  },
});

pullRequestStore.subscribe((state) => {
  useDialogStore
    .getState()
    .setModalScope("pull-request-dialog", state.dialogOpen);
});

// React selector hook bound to the shared singleton `pullRequestStore`.
export function usePullRequestStore<T>(
  selector: (state: PullRequestStoreState) => T,
): T {
  return useStore(pullRequestStore, selector);
}

// Modal predicate exported through `@/features/pull-requests` for shell shortcut blocking.
export function isPullRequestDialogOpen(): boolean {
  return pullRequestStore.getState().dialogOpen;
}
