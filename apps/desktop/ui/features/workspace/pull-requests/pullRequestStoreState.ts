/**
 * Shared state types, store options, and initial snapshots for `pullRequestStore`.
 */
import {
  type BranchPullRequestStatus,
  type CommandFailureCode,
  type CreatePullRequestResult,
  PR_CACHE_TTL_MS,
  type PreparePullRequestResult,
  type PullRequestCheck,
  type PullRequestCheckLogResult,
  type PullRequestLinkedThread,
  type PullRequestReviewThreadsResult,
  type PullRequestSnapshot,
  type ThreadPullRequestLink,
} from "@pamu/contracts";

/** Maximum cached execution-root PR slices kept in memory (LRU eviction). */
export const MAX_CACHED_PR_ROOTS = 32;

/** Maximum cached per-thread linked PR lists kept in memory (LRU eviction). */
export const MAX_CACHED_PR_THREADS = 64;

/** Maximum cached per-PR review thread lists kept in memory (LRU eviction). */
export const MAX_CACHED_PR_REVIEW_THREADS = 32;

/** Maximum cached per-check failure log excerpts kept in memory (LRU eviction). */
export const MAX_CACHED_PR_CHECK_LOGS = 64;

/** Maximum concurrent PR check-log fetches across manual refreshes, retries, and Auto-fix. */
export const MAX_CONCURRENT_CHECK_LOG_FETCHES = 3;

export interface PullRequestStoreOptions {
  now?: () => number;
}

export interface ExecutionRootPullRequestSlice {
  branchName: string | null;
  status: BranchPullRequestStatus | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  lastFetchedAt: number | null;
  linkedThreads: PullRequestLinkedThread[];
  linkedThreadsKey: string | null;
  linkedThreadsLoading: boolean;
  linkedThreadsError: string | null;
}

export interface ThreadPullRequestLinksSlice {
  items: ThreadPullRequestLink[];
  loading: boolean;
  error: string | null;
  loaded: boolean;
}

export interface PullRequestReviewThreadsSlice {
  result: PullRequestReviewThreadsResult | null;
  loading: boolean;
  error: string | null;
  loaded: boolean;
}

export interface PullRequestCheckLogSlice {
  result: PullRequestCheckLogResult | null;
  loading: boolean;
  error: string | null;
  loaded: boolean;
}

export interface SyncExecutionRootParams {
  workspaceId: string | null;
  worktreePath?: string | null;
  rootKey: string | null;
  branchName: string | null;
  threadId: string | null;
  gitAvailable: boolean;
  hasRemotes: boolean;
  detachedHead: boolean;
}

export interface PreservedPullRequestDraft {
  rootKey: string;
  branchName: string | null;
  selectedTargetRemote: string | null;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface PullRequestStoreState {
  activeRootKey: string | null;
  activeWorkspaceId: string | null;
  activeWorktreePath: string | null;
  activeBranch: string | null;
  activeThreadId: string | null;
  gitAvailable: boolean;
  hasRemotes: boolean;
  detachedHead: boolean;
  byRoot: Record<string, ExecutionRootPullRequestSlice>;
  rootOrder: string[];
  threadLinksByThreadId: Record<string, ThreadPullRequestLinksSlice>;
  threadLinksOrder: string[];
  reviewThreadsByPr: Record<string, PullRequestReviewThreadsSlice>;
  reviewThreadsOrder: string[];
  checkLogsByKey: Record<string, PullRequestCheckLogSlice>;
  checkLogsOrder: string[];
  dispatchingByThreadId: Record<string, "autofix" | "single">;

  dialogOpen: boolean;
  statusPopoverOpen: boolean;
  preservedDraft: PreservedPullRequestDraft | null;
  preparing: boolean;
  prepareResult: PreparePullRequestResult | null;
  prepareError: string | null;
  prepareErrorId: string | null;
  selectedTargetRemote: string | null;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  generatingDraft: boolean;
  generationRequestId: string | null;
  generationError: string | null;
  pushingBeforeCreate: boolean;
  pushOperationId: string | null;
  pushError: string | null;
  confirmDefaultBranchPush: boolean;
  requiresDefaultBranchPushConfirm: boolean;
  creating: boolean;
  createResult: CreatePullRequestResult | null;
  createError: string | null;
  createErrorCode: CommandFailureCode | null;
  createErrorId: string | null;

  syncExecutionRoot: (params: SyncExecutionRootParams) => void;
  refreshBranchStatus: (options?: {
    forceRefresh?: boolean;
  }) => Promise<BranchPullRequestStatus | null>;
  loadLinkedThreads: (
    pr?: PullRequestSnapshot | null,
  ) => Promise<PullRequestLinkedThread[]>;
  loadThreadPullRequests: (
    threadId: string,
    options?: { silent?: boolean },
  ) => Promise<ThreadPullRequestLink[]>;
  loadReviewThreads: (
    pr?: PullRequestSnapshot | null,
    options?: { forceRefresh?: boolean },
  ) => Promise<PullRequestReviewThreadsResult | null>;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
    options?: { forceRefresh?: boolean },
  ) => Promise<PullRequestCheckLogResult | null>;
  invalidatePullRequestFeedback: (pr: PullRequestSnapshot) => void;
  openCreatePullRequestDialog: () => Promise<void>;
  recheckPreparePullRequest: () => Promise<void>;
  closePullRequestDialog: (options?: { preserveDraft?: boolean }) => void;
  setStatusPopoverOpen: (open: boolean) => void;
  openStatusPopover: () => void;
  setBaseBranch: (baseBranch: string) => void;
  setTargetRemote: (remoteName: string) => Promise<void>;
  setConfirmDefaultBranchPush: (confirmed: boolean) => void;
  setTitle: (title: string) => void;
  setBody: (body: string) => void;
  setDraft: (draft: boolean) => void;
  generatePullRequestDraft: () => Promise<boolean>;
  cancelPullRequestDraftGeneration: () => Promise<void>;
  submitCreatePullRequest: () => Promise<boolean>;
  pushAndCreatePullRequest: () => Promise<boolean>;
  cancelPushBeforeCreate: () => Promise<void>;
  tryBeginAgentDispatch: (
    threadId: string,
    kind: "autofix" | "single",
  ) => boolean;
  endAgentDispatch: (threadId: string) => void;
}

export const EMPTY_ROOT_SLICE: ExecutionRootPullRequestSlice = {
  branchName: null,
  status: null,
  loading: false,
  refreshing: false,
  error: null,
  lastFetchedAt: null,
  linkedThreads: [],
  linkedThreadsKey: null,
  linkedThreadsLoading: false,
  linkedThreadsError: null,
};

export const EMPTY_THREAD_LINKS_SLICE: ThreadPullRequestLinksSlice = {
  items: [],
  loading: false,
  error: null,
  loaded: false,
};

export const EMPTY_REVIEW_THREADS_SLICE: PullRequestReviewThreadsSlice = {
  result: null,
  loading: false,
  error: null,
  loaded: false,
};

export const EMPTY_CHECK_LOG_SLICE: PullRequestCheckLogSlice = {
  result: null,
  loading: false,
  error: null,
  loaded: false,
};

export const EMPTY_DIALOG_STATE = {
  dialogOpen: false,
  preparing: false,
  prepareResult: null as PreparePullRequestResult | null,
  prepareError: null as string | null,
  prepareErrorId: null as string | null,
  selectedTargetRemote: null as string | null,
  baseBranch: "",
  title: "",
  body: "",
  draft: false,
  generatingDraft: false,
  generationRequestId: null as string | null,
  generationError: null as string | null,
  pushingBeforeCreate: false,
  pushOperationId: null as string | null,
  pushError: null as string | null,
  confirmDefaultBranchPush: false,
  requiresDefaultBranchPushConfirm: false,
  creating: false,
  createResult: null as CreatePullRequestResult | null,
  createError: null as string | null,
  createErrorCode: null as CommandFailureCode | null,
  createErrorId: null as string | null,
};

export const INITIAL_PR_DATA_STATE = {
  activeRootKey: null as string | null,
  activeWorkspaceId: null as string | null,
  activeWorktreePath: null as string | null,
  activeBranch: null as string | null,
  activeThreadId: null as string | null,
  gitAvailable: false,
  hasRemotes: false,
  detachedHead: false,
  byRoot: {} as Record<string, ExecutionRootPullRequestSlice>,
  rootOrder: [] as string[],
  threadLinksByThreadId: {} as Record<string, ThreadPullRequestLinksSlice>,
  threadLinksOrder: [] as string[],
  reviewThreadsByPr: {} as Record<string, PullRequestReviewThreadsSlice>,
  reviewThreadsOrder: [] as string[],
  checkLogsByKey: {} as Record<string, PullRequestCheckLogSlice>,
  checkLogsOrder: [] as string[],
  dispatchingByThreadId: {} as Record<string, "autofix" | "single">,
  statusPopoverOpen: false,
  preservedDraft: null as PreservedPullRequestDraft | null,
  ...EMPTY_DIALOG_STATE,
};

// Returns the PR state slice for `rootKey`, falling back to an immutable empty slice.
export function getExecutionRootPullRequestSlice(
  byRoot: Record<string, ExecutionRootPullRequestSlice>,
  rootKey: string | null,
): ExecutionRootPullRequestSlice {
  if (!rootKey) return EMPTY_ROOT_SLICE;
  return byRoot[rootKey] ?? EMPTY_ROOT_SLICE;
}

// Selects the cached pull request matching the currently active execution root and branch.
export function selectActiveBranchPullRequest(
  state: Pick<
    PullRequestStoreState,
    "byRoot" | "activeRootKey" | "activeBranch"
  >,
): PullRequestSnapshot | null {
  const slice = getExecutionRootPullRequestSlice(
    state.byRoot,
    state.activeRootKey,
  );
  if (slice.branchName !== state.activeBranch) {
    return null;
  }
  return slice.status?.pullRequest ?? null;
}

// Returns the forward-linked PR slice for `threadId`, falling back to an immutable empty slice.
export function getThreadPullRequestLinksSlice(
  byThreadId: Record<string, ThreadPullRequestLinksSlice>,
  threadId: string | null,
): ThreadPullRequestLinksSlice {
  if (!threadId) return EMPTY_THREAD_LINKS_SLICE;
  return byThreadId[threadId] ?? EMPTY_THREAD_LINKS_SLICE;
}

// Builds a stable identity key for one pull request's reverse linked-threads and review-threads queries.
export function buildLinkedThreadsKey(pr: PullRequestSnapshot): string {
  return `${pr.host}|${pr.repositoryKey}|${pr.number}`;
}

// Returns linked threads only when `slice.linkedThreadsKey` matches `pr`, preventing stale cross-PR display.
export function selectLinkedThreadsForPullRequest(
  slice: ExecutionRootPullRequestSlice,
  pr: PullRequestSnapshot | null | undefined,
): PullRequestLinkedThread[] {
  if (!pr) return [];
  return slice.linkedThreadsKey === buildLinkedThreadsKey(pr)
    ? slice.linkedThreads
    : [];
}

// Builds a stable identity key for one CI check log cache entry scoped to a pull request.
export function buildPullRequestCheckLogKey(
  pr: Pick<PullRequestSnapshot, "host" | "repositoryKey" | "number">,
  check: Pick<PullRequestCheck, "workflowName" | "name" | "detailsUrl">,
): string {
  return `${pr.host}|${pr.repositoryKey}|${pr.number}|${check.workflowName ?? ""}|${check.name}|${check.detailsUrl ?? ""}`;
}

// Returns the cached review-threads slice for `pr`, falling back to an immutable empty slice.
export function getPullRequestReviewThreadsSlice(
  reviewThreadsByPr: Record<string, PullRequestReviewThreadsSlice>,
  pr: PullRequestSnapshot | null | undefined,
): PullRequestReviewThreadsSlice {
  if (!pr) return EMPTY_REVIEW_THREADS_SLICE;
  return (
    reviewThreadsByPr[buildLinkedThreadsKey(pr)] ?? EMPTY_REVIEW_THREADS_SLICE
  );
}

// Returns the cached check-log slice for one check on `pr`, falling back to an immutable empty slice.
export function getPullRequestCheckLogSlice(
  checkLogsByKey: Record<string, PullRequestCheckLogSlice>,
  pr: Pick<PullRequestSnapshot, "host" | "repositoryKey" | "number">,
  check: Pick<PullRequestCheck, "workflowName" | "name" | "detailsUrl">,
): PullRequestCheckLogSlice {
  return (
    checkLogsByKey[buildPullRequestCheckLogKey(pr, check)] ??
    EMPTY_CHECK_LOG_SLICE
  );
}

// Creates per-thread single-flight dispatch lock actions shared across PR surfaces.
export function createPullRequestDispatchActions(
  set: (
    partial: (
      state: PullRequestStoreState,
    ) => Partial<PullRequestStoreState> | PullRequestStoreState,
  ) => void,
  get: () => PullRequestStoreState,
) {
  return {
    tryBeginAgentDispatch: (
      threadId: string,
      kind: "autofix" | "single",
    ): boolean => {
      if (get().dispatchingByThreadId[threadId] !== undefined) {
        return false;
      }
      set((state) => ({
        dispatchingByThreadId: {
          ...state.dispatchingByThreadId,
          [threadId]: kind,
        },
      }));
      return true;
    },
    endAgentDispatch: (threadId: string): void => {
      set((state) => {
        if (state.dispatchingByThreadId[threadId] === undefined) {
          return state;
        }
        const next = { ...state.dispatchingByThreadId };
        delete next[threadId];
        return { dispatchingByThreadId: next };
      });
    },
  };
}

// Builds a fresh `BranchPullRequestStatus` wrapper when a PR is discovered or created locally.
export function buildStatusFromSnapshot(
  existing: BranchPullRequestStatus | null,
  pr: PullRequestSnapshot,
): BranchPullRequestStatus {
  return {
    available: true,
    unavailableReason: null,
    message: null,
    forgeKind:
      pr.forgeKind && pr.forgeKind !== "unknown"
        ? pr.forgeKind
        : (existing?.forgeKind ?? "github"),
    host: pr.host,
    repositoryKey: pr.repositoryKey,
    currentBranch: pr.headBranch,
    pullRequest: pr,
    compareUrl: existing?.compareUrl ?? null,
    fromCache: false,
    retryAfterMs: null,
  };
}

// Returns whether an execution-root PR slice is still within its refresh/backoff cooldown window.
export function isWithinRefreshCooldown(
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

// Prunes generation-counter and optional paired in-flight entries evicted from a bounded LRU cache map.
export function pruneGenMap(
  genMap: Map<string, number>,
  retained: Readonly<Record<string, unknown>>,
  activeKey: string | null,
  inFlightMap?: Map<string, unknown>,
): void {
  for (const key of genMap.keys()) {
    if (key !== activeKey && retained[key] === undefined) {
      genMap.delete(key);
      inFlightMap?.delete(key);
    }
  }
}
