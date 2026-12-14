/**
 * Shared Zustand store acting as the single source of truth for the active execution root's
 * local Git status, staged/unstaged selection, lazy single-file diffs, bounded LRU diff cache,
 * watcher revision invalidation, and file-level staging/unstaging mutations.
 * Delegates write-lease occupancy checks exclusively to `writeLeaseStore`.
 */

import type { GitDiffScope, GitStatusSnapshot } from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  discardGitFiles,
  fetchGitRemote,
  getGitDiff,
  getGitStatus,
  pullGitRemote,
  stageGitFiles,
  stashPopGitChanges,
  stashPushGitChanges,
  unstageGitFiles,
} from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import {
  type ExecutionRootTarget,
  matchesExecutionRootEvent,
} from "@/lib/executionRoot";
import { upsertLruRecord } from "@/lib/utils";
import {
  buildGitDiffCacheKey,
  isWriteLeaseBusyError,
  MAX_CACHED_GIT_DIFFS,
} from "./gitModel";
import {
  DEFAULT_WRITE_LEASE_BLOCKED_MESSAGE,
  entriesForScope,
  INITIAL_WORKSPACE_GIT_STATE,
  reconcileSelection,
  type WorkspaceGitStoreState,
  type WorkspaceGitTransport,
} from "./workspaceGitStoreHelpers";
import {
  createWorkspaceWriteLeaseStore,
  type WorkspaceWriteLeaseStoreState,
  workspaceWriteLeaseStore,
} from "./writeLeaseStore";

export type {
  GitDiffViewStyle,
  WorkspaceGitStoreState,
  WorkspaceGitTransport,
} from "./workspaceGitStoreHelpers";

const defaultTransport: WorkspaceGitTransport = {
  getGitStatus,
  getGitDiff,
  stageGitFiles,
  unstageGitFiles,
  discardGitFiles,
  stashPushGitChanges,
  stashPopGitChanges,
  fetchGitRemote,
  pullGitRemote,
};

type BoundGitRoot = Pick<
  ExecutionRootTarget,
  "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
>;

// Creates an isolated execution-root Git store backed by the given transport, LRU diff cache, and write-lease store.
export function createWorkspaceGitStore(
  transport: WorkspaceGitTransport = defaultTransport,
  maxCachedDiffs: number = MAX_CACHED_GIT_DIFFS,
  writeLeaseStore: StoreApi<WorkspaceWriteLeaseStoreState> = createWorkspaceWriteLeaseStore(),
) {
  let rootGen = 0;
  let statusRequestGen = 0;
  let diffRequestGen = 0;

  return createStore<WorkspaceGitStoreState>((set, get) => {
    // Returns the currently bound execution root descriptor, or null when unbound.
    function currentBoundRoot(): BoundGitRoot | null {
      const state = get();
      if (!state.workspaceId || !state.rootKey) return null;
      return {
        workspaceId: state.workspaceId,
        worktreePath: state.worktreePath,
        rootKey: state.rootKey,
        executionRootKey: state.executionRootKey ?? "",
      };
    }

    // Lazily loads or serves from LRU cache the single-file diff for `(path, scope)` with generation cancellation.
    async function loadDiffForSelection(
      targetRoot: BoundGitRoot,
      path: string | null,
      scope: GitDiffScope,
      options?: { force?: boolean },
    ): Promise<void> {
      const expectedRootGen = rootGen;
      diffRequestGen += 1;
      const expectedDiffGen = diffRequestGen;

      if (!path) {
        set({
          activeDiff: null,
          diffLoading: false,
          diffError: null,
        });
        return;
      }

      const currentRevision = get().revision;
      const cacheKey = buildGitDiffCacheKey({
        rootKey: targetRoot.rootKey,
        revision: currentRevision,
        scope,
        path,
      });

      if (!options?.force) {
        const cached = get().diffCache[cacheKey];
        if (cached) {
          set({
            activeDiff: cached,
            diffLoading: false,
            diffError: null,
          });
          return;
        }
      }

      set({ diffLoading: true, diffError: null });

      try {
        const diff = await transport.getGitDiff({
          workspaceId: targetRoot.workspaceId,
          worktreePath: targetRoot.worktreePath,
          path,
          scope,
        });
        if (rootGen !== expectedRootGen || diffRequestGen !== expectedDiffGen) {
          return;
        }
        set((state) => {
          const { record, order } = upsertLruRecord(
            state.diffCache,
            state.diffCacheOrder,
            cacheKey,
            diff,
            cacheKey,
            maxCachedDiffs,
          );
          return {
            activeDiff: diff,
            diffLoading: false,
            diffError: null,
            diffCache: record,
            diffCacheOrder: order,
          };
        });
      } catch (error) {
        if (rootGen !== expectedRootGen || diffRequestGen !== expectedDiffGen) {
          return;
        }
        set({
          activeDiff: null,
          diffLoading: false,
          diffError: extractErrorMessage(error),
        });
      }
    }

    // Commits a newly fetched or mutation-returned snapshot, syncing write-lease state and refreshing the diff.
    async function commitSnapshot(
      targetRoot: BoundGitRoot,
      snapshot: GitStatusSnapshot,
      options: {
        bumpRevision: boolean;
        clearDiffCache: boolean;
        reloadDiff: boolean;
      },
    ): Promise<void> {
      const activeSource = get().activeSource;
      const nextEntries = entriesForScope(snapshot, activeSource);
      const nextSelectedPath = reconcileSelection(
        nextEntries,
        get().selectedPath,
      );
      const selectionChanged =
        nextSelectedPath !== get().selectedPath ||
        activeSource !== get().selectedScope;

      writeLeaseStore
        .getState()
        .syncFromSnapshot(snapshot.summary.writeLeaseBusy);

      set((state) => ({
        status: snapshot,
        loading: false,
        refreshing: false,
        error: null,
        revision: options.bumpRevision ? state.revision + 1 : state.revision,
        selectedPath: nextSelectedPath,
        selectedScope: activeSource,
        ...(options.clearDiffCache
          ? { diffCache: {}, diffCacheOrder: [] }
          : {}),
        ...(!nextSelectedPath
          ? { activeDiff: null, diffLoading: false, diffError: null }
          : {}),
      }));

      if (nextSelectedPath && (options.reloadDiff || selectionChanged)) {
        await loadDiffForSelection(targetRoot, nextSelectedPath, activeSource, {
          force: options.clearDiffCache,
        });
      }
    }

    // Runs a write-lease-guarded status-returning local Git mutation on the bound execution root.
    async function runStatusMutation(
      execute: (targetRoot: BoundGitRoot) => Promise<GitStatusSnapshot>,
    ): Promise<boolean> {
      const targetRoot = currentBoundRoot();
      if (!targetRoot || get().mutating) return false;

      if (writeLeaseStore.getState().writeLeaseBusy) {
        set({
          mutationError: DEFAULT_WRITE_LEASE_BLOCKED_MESSAGE,
        });
        return false;
      }

      const expectedRootGen = rootGen;
      writeLeaseStore.getState().markMutationBlocked(false);
      set({
        mutating: true,
        mutationError: null,
      });

      try {
        const nextSnapshot = await execute(targetRoot);
        if (rootGen !== expectedRootGen) return false;
        set({ mutating: false });
        await commitSnapshot(targetRoot, nextSnapshot, {
          bumpRevision: true,
          clearDiffCache: true,
          reloadDiff: true,
        });
        return true;
      } catch (error) {
        if (rootGen !== expectedRootGen) return false;
        writeLeaseStore
          .getState()
          .markMutationBlocked(isWriteLeaseBusyError(error));
        set({
          mutating: false,
          mutationError: extractErrorMessage(error),
        });
        return false;
      }
    }

    return {
      ...INITIAL_WORKSPACE_GIT_STATE,

      // Switches the bound execution root, clears prior cache/selection, and loads fresh Git status.
      bindExecutionRoot: async (executionRoot) => {
        rootGen += 1;
        statusRequestGen += 1;
        diffRequestGen += 1;
        const expectedRootGen = rootGen;
        const expectedStatusGen = statusRequestGen;

        writeLeaseStore.getState().resetWorkspaceSnapshot();
        set((state) => ({
          ...INITIAL_WORKSPACE_GIT_STATE,
          workspaceId: executionRoot?.workspaceId ?? null,
          worktreePath: executionRoot?.worktreePath ?? null,
          rootKey: executionRoot?.rootKey ?? null,
          executionRootKey: executionRoot?.executionRootKey ?? null,
          loading: executionRoot !== null,
          revision: state.revision + 1,
          diffStyle: state.diffStyle,
          wrapLines: state.wrapLines,
        }));

        if (!executionRoot) return;

        try {
          const snapshot = await transport.getGitStatus(
            executionRoot.workspaceId,
            executionRoot.worktreePath,
          );
          if (
            rootGen !== expectedRootGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return;
          }
          await commitSnapshot(executionRoot, snapshot, {
            bumpRevision: false,
            clearDiffCache: false,
            reloadDiff: true,
          });
        } catch (error) {
          if (
            rootGen !== expectedRootGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return;
          }
          set({
            loading: false,
            refreshing: false,
            error: extractErrorMessage(error),
          });
        }
      },

      // Refreshes Git status for the currently bound execution root, optionally invalidating cached diffs.
      refreshStatus: async (options) => {
        const targetRoot = currentBoundRoot();
        if (!targetRoot) return null;

        const expectedRootGen = rootGen;
        statusRequestGen += 1;
        const expectedStatusGen = statusRequestGen;
        const invalidate = options?.invalidateDiffs ?? true;

        if (!options?.silent) {
          set({ refreshing: true, error: null });
        }

        try {
          const snapshot = await transport.getGitStatus(
            targetRoot.workspaceId,
            targetRoot.worktreePath,
          );
          if (
            rootGen !== expectedRootGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return null;
          }
          await commitSnapshot(targetRoot, snapshot, {
            bumpRevision: invalidate,
            clearDiffCache: invalidate,
            reloadDiff: invalidate,
          });
          return snapshot;
        } catch (error) {
          if (
            rootGen !== expectedRootGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return null;
          }
          set({
            loading: false,
            refreshing: false,
            error: extractErrorMessage(error),
          });
          return null;
        }
      },

      // Reacts to backend `.git` watcher notifications strictly matching the bound execution root.
      handleGitChangedEvent: async (event) => {
        if (!matchesExecutionRootEvent(currentBoundRoot(), event)) return;
        await get().refreshStatus({ silent: true, invalidateDiffs: true });
      },

      // Switches the Changes pane list between `unstaged` and `staged`, reconciling selection and diff.
      setActiveSource: async (source) => {
        const targetRoot = currentBoundRoot();
        const currentPath = get().selectedPath;
        const nextEntries = entriesForScope(get().status, source);
        const nextSelectedPath = reconcileSelection(nextEntries, currentPath);

        set({
          activeSource: source,
          selectedPath: nextSelectedPath,
          selectedScope: source,
        });

        if (!targetRoot) return;
        await loadDiffForSelection(targetRoot, nextSelectedPath, source);
      },

      // Selects one changed file path in the specified scope and lazily loads its single-file diff.
      selectChange: async (path, scope) => {
        const targetRoot = currentBoundRoot();
        const nextScope = scope ?? get().activeSource;
        set({
          activeSource: nextScope,
          selectedPath: path,
          selectedScope: nextScope,
        });
        if (!targetRoot) return;
        await loadDiffForSelection(targetRoot, path, nextScope);
      },

      // Stages one or more execution-root files while enforcing active write-lease protection.
      stageFiles: (paths) =>
        paths.length === 0
          ? Promise.resolve(false)
          : runStatusMutation((root) =>
              transport.stageGitFiles({
                workspaceId: root.workspaceId,
                worktreePath: root.worktreePath,
                paths,
              }),
            ),

      // Unstages one or more execution-root files while enforcing active write-lease protection.
      unstageFiles: (paths) =>
        paths.length === 0
          ? Promise.resolve(false)
          : runStatusMutation((root) =>
              transport.unstageGitFiles({
                workspaceId: root.workspaceId,
                worktreePath: root.worktreePath,
                paths,
              }),
            ),

      // Discards unstaged working-tree edits (or deletes untracked files) for the specified paths.
      discardFiles: (paths) =>
        paths.length === 0
          ? Promise.resolve(false)
          : runStatusMutation((root) =>
              (transport.discardGitFiles ?? discardGitFiles)({
                workspaceId: root.workspaceId,
                worktreePath: root.worktreePath,
                paths,
              }),
            ),

      // Saves working-tree modifications onto the Git stash stack.
      stashPush: (options) =>
        runStatusMutation((root) =>
          (transport.stashPushGitChanges ?? stashPushGitChanges)({
            workspaceId: root.workspaceId,
            worktreePath: root.worktreePath,
            message: options?.message ?? null,
            includeUntracked: options?.includeUntracked ?? true,
          }),
        ),

      // Pops the latest Git stash entry onto the bound execution root.
      stashPop: () =>
        runStatusMutation((root) =>
          (transport.stashPopGitChanges ?? stashPopGitChanges)({
            workspaceId: root.workspaceId,
            worktreePath: root.worktreePath,
          }),
        ),

      // Fetches remote refs with `--prune` for the bound execution root.
      fetchRemote: () =>
        runStatusMutation((root) =>
          (transport.fetchGitRemote ?? fetchGitRemote)({
            workspaceId: root.workspaceId,
            worktreePath: root.worktreePath,
          }),
        ),

      // Fast-forward pulls (`git pull --ff-only`) the current branch for the bound execution root.
      pullRemote: () =>
        runStatusMutation((root) =>
          (transport.pullGitRemote ?? pullGitRemote)({
            workspaceId: root.workspaceId,
            worktreePath: root.worktreePath,
          }),
        ),

      // Stages every currently unstaged file in the bound execution root.
      stageAll: () => {
        const paths = (get().status?.unstaged ?? []).map((entry) => entry.path);
        return get().stageFiles(paths);
      },

      // Unstages every currently staged file in the bound execution root.
      unstageAll: () => {
        const paths = (get().status?.staged ?? []).map((entry) => entry.path);
        return get().unstageFiles(paths);
      },

      // Switches `<CodeView>` between unified and split diff presentation.
      setDiffStyle: (diffStyle) => set({ diffStyle }),

      // Toggles soft line wrapping inside the `<CodeView>` diff viewer.
      toggleWrapLines: () => set((state) => ({ wrapLines: !state.wrapLines })),

      // Returns the authoritative live write-lease busy state for this Git store's execution root.
      isWriteLeaseBusy: () => writeLeaseStore.getState().writeLeaseBusy,

      // Marks or clears transient write-lease rejection state in the backing write-lease store.
      markWriteLeaseBlocked: (blocked) => {
        writeLeaseStore.getState().markMutationBlocked(blocked);
      },

      // Dismisses any inline staging/unstaging error alert and clears transient write-lease rejection flags.
      dismissMutationError: () => {
        writeLeaseStore.getState().markMutationBlocked(false);
        set({ mutationError: null });
      },

      // Commits a refreshed snapshot produced by sibling Git flows only when it matches the bound execution root.
      applyExternalSnapshot: async (snapshot) => {
        const targetRoot = currentBoundRoot();
        if (!targetRoot || !matchesExecutionRootEvent(targetRoot, snapshot)) {
          return;
        }
        await commitSnapshot(targetRoot, snapshot, {
          bumpRevision: true,
          clearDiffCache: true,
          reloadDiff: true,
        });
      },

      // Resets all workspace Git state cleanly (primarily for test isolation).
      reset: () => {
        rootGen += 1;
        statusRequestGen += 1;
        diffRequestGen += 1;
        writeLeaseStore.getState().resetWorkspaceSnapshot();
        set({ ...INITIAL_WORKSPACE_GIT_STATE });
      },
    };
  });
}

/** Singleton execution-root Git store shared across Changes pane, Files tree, Branch Switcher, and Commit dialog. */
export const workspaceGitStore = createWorkspaceGitStore(
  defaultTransport,
  MAX_CACHED_GIT_DIFFS,
  workspaceWriteLeaseStore,
);

// React selector hook bound to the shared singleton `workspaceGitStore`.
export function useWorkspaceGitStore<T>(
  selector: (state: WorkspaceGitStoreState) => T,
): T {
  return useStore(workspaceGitStore, selector);
}
