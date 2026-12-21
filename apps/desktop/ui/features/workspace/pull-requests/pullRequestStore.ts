/**
 * Per-ExecutionRoot Zustand store managing branch Pull Request status snapshots,
 * 60-second visibility cooldown throttling with explicit `forceRefresh`, pre-flight PR
 * preparation, duplicate-safe PR creation, reverse linked-thread lookups, and popover/dialog state.
 */
import { PR_CACHE_TTL_MS } from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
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
import { evaluatePullRequestCreateGuard } from "./pullRequestModel";
import {
  buildLinkedThreadsKey,
  buildStatusFromSnapshot,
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

// Creates an isolated per-ExecutionRoot pull-request store with injectable transport and clock.
export function createPullRequestStore(
  transport: PullRequestStoreTransport = defaultTransport,
  deps: PullRequestStoreDeps = {},
) {
  const clock = deps.now ?? (() => Date.now());
  const notifyActivePr = deps.onActiveBranchPullRequestChange;
  let onPullRequestCreated = deps.onPullRequestCreated;

  let activeRootGen = 0;
  let dialogSessionGen = 0;
  let prepareGen = 0;
  const statusGenByRoot = new Map<string, number>();
  const linkedThreadsGenByRoot = new Map<string, number>();
  const threadLinksGenByThread = new Map<string, number>();

  return createStore<PullRequestStoreState>((set, get) => {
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
      threadId: string,
      updater: (
        prev: ThreadPullRequestLinksSlice,
      ) => ThreadPullRequestLinksSlice,
    ): ThreadPullRequestLinksSlice {
      const prev =
        get().threadLinksByThreadId[threadId] ?? EMPTY_THREAD_LINKS_SLICE;
      const next = updater(prev);
      set((state) => {
        const updated = upsertLruRecord(
          state.threadLinksByThreadId,
          state.threadLinksOrder,
          threadId,
          next,
          state.activeThreadId,
          MAX_CACHED_PR_THREADS,
        );
        pruneGenMap(
          threadLinksGenByThread,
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
      rootKey: string,
      updater: (
        prev: ExecutionRootPullRequestSlice,
      ) => ExecutionRootPullRequestSlice,
    ): ExecutionRootPullRequestSlice {
      const prev = get().byRoot[rootKey] ?? EMPTY_ROOT_SLICE;
      const next = updater(prev);
      set((state) => {
        const updated = upsertLruRecord(
          state.byRoot,
          state.rootOrder,
          rootKey,
          next,
          state.activeRootKey,
          MAX_CACHED_PR_ROOTS,
        );
        pruneGenMap(statusGenByRoot, updated.record, state.activeRootKey);
        pruneGenMap(
          linkedThreadsGenByRoot,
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

    // Loads pre-flight readiness for the active root and initializes create-form defaults.
    async function runPrepare(options: {
      preserveForm: boolean;
    }): Promise<void> {
      const state = get();
      if (!state.activeWorkspaceId || !state.activeRootKey) {
        set({
          preparing: false,
          prepareResult: null,
          prepareError: null,
          prepareErrorId: null,
        });
        return;
      }

      const expectedRootGen = activeRootGen;
      const expectedDialogGen = dialogSessionGen;
      prepareGen += 1;
      const expectedPrepareGen = prepareGen;
      const rootKey = state.activeRootKey;

      set({
        preparing: true,
        prepareError: null,
        prepareErrorId: null,
      });

      try {
        const result = await transport.preparePullRequest({
          workspaceId: state.activeWorkspaceId,
          worktreePath: state.activeWorktreePath,
          threadId: state.activeThreadId,
        });
        if (
          activeRootGen !== expectedRootGen ||
          dialogSessionGen !== expectedDialogGen ||
          prepareGen !== expectedPrepareGen
        ) {
          return;
        }

        const current = get();
        const nextBase =
          options.preserveForm && current.baseBranch.trim()
            ? current.baseBranch
            : (result.defaultBaseBranch ?? "");
        const nextTitle =
          options.preserveForm && current.title.trim()
            ? current.title
            : result.suggestedTitle;
        const nextBody =
          options.preserveForm && current.body.trim()
            ? current.body
            : result.suggestedBody;

        set({
          preparing: false,
          prepareResult: result,
          prepareError: null,
          prepareErrorId: null,
          baseBranch: nextBase,
          title: nextTitle,
          body: nextBody,
        });

        // If pre-flight discovered an open PR, immediately sync the root cache and composer pill.
        if (result.existingPullRequest) {
          const existingPr = result.existingPullRequest;
          patchRootSlice(rootKey, (prev) => ({
            ...prev,
            branchName: existingPr.headBranch,
            status: buildStatusFromSnapshot(prev.status, existingPr),
            lastFetchedAt: clock(),
            error: null,
          }));
          notifyActivePr?.(existingPr);
          void get().loadLinkedThreads(existingPr);
          if (state.activeThreadId) {
            void get().loadThreadPullRequests(state.activeThreadId, {
              silent: true,
            });
          }
        }
      } catch (error) {
        if (
          activeRootGen !== expectedRootGen ||
          dialogSessionGen !== expectedDialogGen ||
          prepareGen !== expectedPrepareGen
        ) {
          return;
        }
        const parts = formatCommandFailureParts(error);
        set({
          preparing: false,
          prepareError: parts.message,
          prepareErrorId: parts.errorId,
        });
      }
    }

    return {
      ...INITIAL_PR_DATA_STATE,

      // Attaches host-level notification callbacks without recreating the store.
      setCallbacks: (callbacks) => {
        onPullRequestCreated = callbacks.onPullRequestCreated;
      },

      // Syncs active ExecutionRoot, branch, and thread context while preserving per-root cache isolation.
      syncExecutionRoot: (params) => {
        const current = get();
        const normalizedWt = normalizeWorktreePath(params.worktreePath);
        const rootChanged = current.activeRootKey !== params.rootKey;
        const branchChanged =
          !rootChanged && current.activeBranch !== params.branchName;

        if (rootChanged) {
          activeRootGen += 1;
          dialogSessionGen += 1;
          prepareGen += 1;
          const nextSlice = getExecutionRootPullRequestSlice(
            current.byRoot,
            params.rootKey,
          );
          const matchingPr =
            nextSlice.branchName === params.branchName
              ? (nextSlice.status?.pullRequest ?? null)
              : null;

          set({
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
          notifyActivePr?.(matchingPr);
          return;
        }

        if (branchChanged && params.rootKey) {
          activeRootGen += 1;
          dialogSessionGen += 1;
          prepareGen += 1;
          patchRootSlice(params.rootKey, () => ({
            ...EMPTY_ROOT_SLICE,
            branchName: params.branchName,
          }));
          set({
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
          notifyActivePr?.(null);
          return;
        }

        if (
          current.activeThreadId !== params.threadId ||
          current.gitAvailable !== params.gitAvailable ||
          current.hasRemotes !== params.hasRemotes ||
          current.detachedHead !== params.detachedHead
        ) {
          set({
            activeWorkspaceId: params.workspaceId,
            activeWorktreePath: normalizedWt,
            activeThreadId: params.threadId,
            gitAvailable: params.gitAvailable,
            hasRemotes: params.hasRemotes,
            detachedHead: params.detachedHead,
          });
        }
      },

      // Fetches current branch PR status with 60-second cooldown throttling unless `forceRefresh` is true.
      refreshBranchStatus: async (options) => {
        const forceRefresh = options?.forceRefresh ?? false;
        const state = get();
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

        const existingSlice = getExecutionRootPullRequestSlice(
          state.byRoot,
          rootKey,
        );
        if (
          !forceRefresh &&
          isWithinRefreshCooldown(existingSlice, branchName, clock())
        ) {
          return existingSlice.status;
        }

        const nextGen = (statusGenByRoot.get(rootKey) ?? 0) + 1;
        statusGenByRoot.set(rootKey, nextGen);
        const expectedRootGen = activeRootGen;
        patchRootSlice(rootKey, (prev) => ({
          ...prev,
          branchName,
          loading: prev.status === null,
          refreshing: prev.status !== null,
          error: null,
        }));

        try {
          const result = await transport.getBranchPullRequestStatus({
            workspaceId,
            worktreePath: state.activeWorktreePath,
            threadId: state.activeThreadId,
            forceRefresh,
          });
          if (statusGenByRoot.get(rootKey) !== nextGen) return null;
          const latest = get();
          if (
            latest.activeRootKey === rootKey &&
            latest.activeBranch !== branchName
          ) {
            return null;
          }

          patchRootSlice(rootKey, (prev) => ({
            ...prev,
            branchName,
            status: result,
            loading: false,
            refreshing: false,
            error: null,
            lastFetchedAt: clock(),
          }));

          if (
            latest.activeRootKey === rootKey &&
            activeRootGen === expectedRootGen
          ) {
            notifyActivePr?.(result.pullRequest);
            if (result.pullRequest && latest.statusPopoverOpen) {
              void get().loadLinkedThreads(result.pullRequest);
            }
            if (result.pullRequest && state.activeThreadId) {
              void get().loadThreadPullRequests(state.activeThreadId, {
                silent: true,
              });
            }
          }
          return result;
        } catch (error) {
          if (statusGenByRoot.get(rootKey) !== nextGen) return null;
          const parts = formatCommandFailureParts(error);
          patchRootSlice(rootKey, (prev) => ({
            ...prev,
            loading: false,
            refreshing: false,
            error: parts.message,
          }));
          return null;
        }
      },

      // Reverse-looks up all non-deleted local threads associated with the given (or active) PR.
      loadLinkedThreads: async (explicitPr) => {
        const state = get();
        const rootKey = state.activeRootKey;
        if (!rootKey) return [];

        const slice = getExecutionRootPullRequestSlice(state.byRoot, rootKey);
        const pr = explicitPr ?? slice.status?.pullRequest ?? null;
        if (!pr) return [];

        const prKey = buildLinkedThreadsKey(pr);
        const nextGen = (linkedThreadsGenByRoot.get(rootKey) ?? 0) + 1;
        linkedThreadsGenByRoot.set(rootKey, nextGen);

        patchRootSlice(rootKey, (prev) => ({
          ...prev,
          linkedThreadsKey: prKey,
          linkedThreadsLoading: true,
          linkedThreadsError: null,
        }));

        try {
          const threads = await transport.listPullRequestLinkedThreads({
            workspaceId: state.activeWorkspaceId,
            host: pr.host,
            repositoryKey: pr.repositoryKey,
            prNumber: pr.number,
          });
          if (linkedThreadsGenByRoot.get(rootKey) !== nextGen) {
            return [];
          }
          patchRootSlice(rootKey, (prev) => ({
            ...prev,
            linkedThreads: threads,
            linkedThreadsKey: prKey,
            linkedThreadsLoading: false,
            linkedThreadsError: null,
          }));
          return threads;
        } catch (error) {
          if (linkedThreadsGenByRoot.get(rootKey) !== nextGen) {
            return [];
          }
          const parts = formatCommandFailureParts(error);
          patchRootSlice(rootKey, (prev) => ({
            ...prev,
            linkedThreadsLoading: false,
            linkedThreadsError: parts.message,
          }));
          return [];
        }
      },

      // Lists all persisted pull requests associated with one local thread (`pr_list_thread_links`).
      loadThreadPullRequests: async (threadId, options) => {
        const trimmed = threadId.trim();
        if (!trimmed) return [];
        const nextGen = (threadLinksGenByThread.get(trimmed) ?? 0) + 1;
        threadLinksGenByThread.set(trimmed, nextGen);

        if (!options?.silent) {
          patchThreadLinksSlice(trimmed, (prev) => ({
            ...prev,
            loading: true,
            error: null,
          }));
        }

        try {
          const items = await transport.listThreadPullRequests(trimmed);
          if (threadLinksGenByThread.get(trimmed) !== nextGen) {
            return [];
          }
          patchThreadLinksSlice(trimmed, () => ({
            items,
            loading: false,
            error: null,
            loaded: true,
          }));
          return items;
        } catch (error) {
          if (threadLinksGenByThread.get(trimmed) !== nextGen) {
            return [];
          }
          const parts = formatCommandFailureParts(error);
          patchThreadLinksSlice(trimmed, (prev) => ({
            ...prev,
            loading: false,
            error: parts.message,
            loaded: true,
          }));
          return [];
        }
      },

      // Opens the Create/Open PR dialog and runs pre-flight readiness & existing-PR detection.
      openCreatePullRequestDialog: async () => {
        dialogSessionGen += 1;
        set({
          ...EMPTY_DIALOG_STATE,
          statusPopoverOpen: false,
          dialogOpen: true,
        });
        await runPrepare({ preserveForm: false });
      },

      // Re-runs pre-flight checks inside the open PR dialog while preserving any user-typed draft fields.
      recheckPreparePullRequest: async () => {
        if (!get().dialogOpen || get().creating) return;
        set({
          createError: null,
          createErrorCode: null,
          createErrorId: null,
        });
        await runPrepare({ preserveForm: true });
      },

      // Closes the PR dialog unless a creation request is actively in flight.
      closePullRequestDialog: () => {
        if (get().creating) return;
        dialogSessionGen += 1;
        prepareGen += 1;
        set({ ...EMPTY_DIALOG_STATE });
      },

      // Controls the Changes-pane PR status/checks popover visibility and triggers lazy refresh/linked threads on open.
      setStatusPopoverOpen: (open) => {
        set({ statusPopoverOpen: open });
        if (open) {
          void get().refreshBranchStatus({ forceRefresh: false });
          void get().loadLinkedThreads();
        }
      },

      // Opens the PR status/checks popover (closing the create dialog if idle) and refreshes linked threads.
      openStatusPopover: () => {
        if (!get().creating && get().dialogOpen) {
          dialogSessionGen += 1;
          prepareGen += 1;
          set({ ...EMPTY_DIALOG_STATE, statusPopoverOpen: true });
        } else {
          set({ statusPopoverOpen: true });
        }
        void get().refreshBranchStatus({ forceRefresh: false });
        void get().loadLinkedThreads();
      },

      // Updates the target base branch input and clears stale submission errors.
      setBaseBranch: (baseBranch) =>
        set({
          baseBranch,
          createError: null,
          createErrorCode: null,
          createErrorId: null,
        }),

      // Updates the PR title input and clears stale submission errors.
      setTitle: (title) =>
        set({
          title,
          createError: null,
          createErrorCode: null,
          createErrorId: null,
        }),

      // Updates the PR description textarea and clears stale submission errors.
      setBody: (body) =>
        set({
          body,
          createError: null,
          createErrorCode: null,
          createErrorId: null,
        }),

      // Toggles Draft PR mode in the creation form.
      setDraft: (draft) => set({ draft }),

      // Creates a pull request (or reuses an existing open PR), updates root cache, and loads linked threads.
      submitCreatePullRequest: async () => {
        const state = get();
        const rootKey = state.activeRootKey;
        const workspaceId = state.activeWorkspaceId;
        if (!rootKey || !workspaceId) return false;

        const guard = evaluatePullRequestCreateGuard({
          prepare: state.prepareResult,
          baseBranch: state.baseBranch,
          title: state.title,
          preparing: state.preparing,
          creating: state.creating,
        });
        if (!guard.canSubmit) return false;

        const expectedRootGen = activeRootGen;
        const expectedDialogGen = dialogSessionGen;
        set({
          creating: true,
          createError: null,
          createErrorCode: null,
          createErrorId: null,
        });

        try {
          const result = await transport.createPullRequest({
            workspaceId,
            worktreePath: state.activeWorktreePath,
            threadId: state.activeThreadId,
            baseBranch: state.baseBranch.trim(),
            title: state.title.trim(),
            body: state.body,
            draft: state.draft,
          });
          if (
            activeRootGen !== expectedRootGen ||
            dialogSessionGen !== expectedDialogGen
          ) {
            return false;
          }

          const pr = result.pullRequest;
          patchRootSlice(rootKey, (prev) => ({
            ...prev,
            branchName: pr.headBranch,
            status: buildStatusFromSnapshot(prev.status, pr),
            loading: false,
            refreshing: false,
            error: null,
            lastFetchedAt: clock(),
          }));

          set({
            creating: false,
            createResult: result,
            createError: null,
            createErrorCode: null,
            createErrorId: null,
          });
          notifyActivePr?.(pr);
          onPullRequestCreated?.(result);
          await get().loadLinkedThreads(pr);
          if (state.activeThreadId) {
            void get().loadThreadPullRequests(state.activeThreadId, {
              silent: true,
            });
          }
          return true;
        } catch (error) {
          if (
            activeRootGen !== expectedRootGen ||
            dialogSessionGen !== expectedDialogGen
          ) {
            return false;
          }
          const parts = formatCommandFailureParts(error);
          set({
            creating: false,
            createError: parts.message,
            createErrorCode: parts.code,
            createErrorId: parts.errorId,
          });
          return false;
        }
      },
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
