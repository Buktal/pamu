/**
 * Shared Zustand store acting as the single source of truth for the active execution root's
 * local Git status, staged/unstaged selection, lazy single-file diffs, bounded LRU diff cache,
 * watcher revision invalidation, and file-level staging/unstaging mutations.
 */

import type {
  GitDiffScope,
  GitPullStrategy,
  GitRemoteSyncResult,
  GitStatusSnapshot,
} from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  cancelGitRemoteSync,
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
import { createClientId, upsertLruRecord } from "@/lib/utils";
import { useSettingsStore } from "@/state";
import { buildGitDiffCacheKey, MAX_CACHED_GIT_DIFFS } from "./gitModel";
import {
  entriesForScope,
  type GitDiffViewStyle,
  type GitRemoteSyncOperationKind,
  INITIAL_WORKSPACE_GIT_STATE,
  reconcileSelection,
  resolveRemoteSyncErrorMessage,
  type WorkspaceGitStoreState,
} from "./workspaceGitStoreHelpers";

export type {
  GitDiffViewStyle,
  GitRemoteSyncOperationKind,
  WorkspaceGitStoreState,
} from "./workspaceGitStoreHelpers";

type BoundGitRoot = Pick<
  ExecutionRootTarget,
  "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
>;

interface GitStoreRuntimeContext {
  set: StoreApi<WorkspaceGitStoreState>["setState"];
  get: StoreApi<WorkspaceGitStoreState>["getState"];
  maxCachedDiffs: number;
  gens: {
    root: number;
    status: number;
    diff: number;
  };
}

type DiffLoader = (
  targetRoot: BoundGitRoot,
  path: string | null,
  scope: GitDiffScope,
  options?: { force?: boolean },
) => Promise<void>;

type SnapshotCommitter = (
  targetRoot: BoundGitRoot,
  snapshot: GitStatusSnapshot,
  options: {
    bumpRevision: boolean;
    clearDiffCache: boolean;
    reloadDiff: boolean;
  },
) => Promise<void>;

type StatusMutationRunner = (
  execute: (targetRoot: BoundGitRoot) => Promise<GitStatusSnapshot>,
) => Promise<boolean>;

type RemoteSyncRunner = (
  kind: GitRemoteSyncOperationKind,
  execute: (
    targetRoot: BoundGitRoot,
    operationId: string,
  ) => Promise<GitRemoteSyncResult>,
) => Promise<GitRemoteSyncResult | null>;

// Generates a unique client operation ID so fetch/pull can be cancelled before settling.
function createRemoteSyncOperationId(): string {
  return createClientId("sync");
}

// Returns the currently bound execution root descriptor, or null when unbound.
function getCurrentBoundRoot(
  get: StoreApi<WorkspaceGitStoreState>["getState"],
): BoundGitRoot | null {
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
function createDiffLoader(ctx: GitStoreRuntimeContext): DiffLoader {
  return async (targetRoot, path, scope, options) => {
    const expectedRootGen = ctx.gens.root;
    ctx.gens.diff += 1;
    const expectedDiffGen = ctx.gens.diff;

    if (!path) {
      ctx.set({
        activeDiff: null,
        diffLoading: false,
        diffError: null,
      });
      return;
    }

    const currentRevision = ctx.get().revision;
    const cacheKey = buildGitDiffCacheKey({
      rootKey: targetRoot.rootKey,
      revision: currentRevision,
      scope,
      path,
    });

    if (!options?.force) {
      const cached = ctx.get().diffCache[cacheKey];
      if (cached) {
        ctx.set({
          activeDiff: cached,
          diffLoading: false,
          diffError: null,
        });
        return;
      }
    }

    ctx.set({ diffLoading: true, diffError: null });

    try {
      const diff = await getGitDiff({
        workspaceId: targetRoot.workspaceId,
        worktreePath: targetRoot.worktreePath,
        path,
        scope,
      });
      if (
        ctx.gens.root !== expectedRootGen ||
        ctx.gens.diff !== expectedDiffGen
      ) {
        return;
      }
      ctx.set((state) => {
        const { record, order } = upsertLruRecord(
          state.diffCache,
          state.diffCacheOrder,
          cacheKey,
          diff,
          cacheKey,
          ctx.maxCachedDiffs,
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
      if (
        ctx.gens.root !== expectedRootGen ||
        ctx.gens.diff !== expectedDiffGen
      ) {
        return;
      }
      ctx.set({
        activeDiff: null,
        diffLoading: false,
        diffError: extractErrorMessage(error),
      });
    }
  };
}

// Commits a newly fetched or mutation-returned snapshot and refreshes the active diff.
function createSnapshotCommitter(
  ctx: GitStoreRuntimeContext,
  loadDiffForSelection: DiffLoader,
): SnapshotCommitter {
  return async (targetRoot, snapshot, options) => {
    const activeSource = ctx.get().activeSource;
    const nextEntries = entriesForScope(snapshot, activeSource);
    const nextSelectedPath = reconcileSelection(
      nextEntries,
      ctx.get().selectedPath,
    );
    const selectionChanged =
      nextSelectedPath !== ctx.get().selectedPath ||
      activeSource !== ctx.get().selectedScope;

    ctx.set((state) => ({
      status: snapshot,
      loading: false,
      refreshing: false,
      error: null,
      revision: options.bumpRevision ? state.revision + 1 : state.revision,
      selectedPath: nextSelectedPath,
      selectedScope: activeSource,
      ...(options.clearDiffCache ? { diffCache: {}, diffCacheOrder: [] } : {}),
      ...(!nextSelectedPath
        ? { activeDiff: null, diffLoading: false, diffError: null }
        : {}),
    }));

    if (nextSelectedPath && (options.reloadDiff || selectionChanged)) {
      await loadDiffForSelection(targetRoot, nextSelectedPath, activeSource, {
        force: options.clearDiffCache,
      });
    }
  };
}

// Runs a status-returning local Git mutation on the bound execution root.
function createStatusMutationRunner(
  ctx: GitStoreRuntimeContext,
  commitSnapshot: SnapshotCommitter,
): StatusMutationRunner {
  return async (execute) => {
    const targetRoot = getCurrentBoundRoot(ctx.get);
    if (!targetRoot || ctx.get().mutating) return false;

    const expectedRootGen = ctx.gens.root;
    ctx.set({
      mutating: true,
      mutationError: null,
    });

    try {
      const nextSnapshot = await execute(targetRoot);
      if (ctx.gens.root !== expectedRootGen) return false;
      ctx.set({ mutating: false });
      await commitSnapshot(targetRoot, nextSnapshot, {
        bumpRevision: true,
        clearDiffCache: true,
        reloadDiff: true,
      });
      return true;
    } catch (error) {
      if (ctx.gens.root !== expectedRootGen) return false;
      ctx.set({
        mutating: false,
        mutationError: extractErrorMessage(error),
      });
      return false;
    }
  };
}

// Builds the initial store state patch when binding or switching the active execution root.
function buildBoundExecutionRootPatch(
  state: WorkspaceGitStoreState,
  executionRoot: BoundGitRoot | null,
): Partial<WorkspaceGitStoreState> {
  const sameRoot = state.rootKey === (executionRoot?.rootKey ?? null);
  const defaultWrap = useSettingsStore.getState().settings.codeWordWrap;
  const wrapLinesOverride = sameRoot ? state.wrapLinesOverride : null;
  return {
    ...INITIAL_WORKSPACE_GIT_STATE,
    workspaceId: executionRoot?.workspaceId ?? null,
    worktreePath: executionRoot?.worktreePath ?? null,
    rootKey: executionRoot?.rootKey ?? null,
    executionRootKey: executionRoot?.executionRootKey ?? null,
    loading: executionRoot !== null,
    revision: state.revision + 1,
    diffStyle: state.diffStyle,
    wrapLinesOverride,
    wrapLines: wrapLinesOverride ?? defaultWrap,
  };
}

// Builds root-binding, status refresh, watcher event, external snapshot, and reset lifecycle actions.
function createGitLifecycleActions(
  ctx: GitStoreRuntimeContext,
  commitSnapshot: SnapshotCommitter,
) {
  return {
    // Switches the bound execution root, clears prior cache/selection, and loads fresh Git status.
    bindExecutionRoot: async (executionRoot: BoundGitRoot | null) => {
      ctx.gens.root += 1;
      ctx.gens.status += 1;
      ctx.gens.diff += 1;
      const expectedRootGen = ctx.gens.root;
      const expectedStatusGen = ctx.gens.status;

      ctx.set((state) => buildBoundExecutionRootPatch(state, executionRoot));

      if (!executionRoot) return;

      try {
        const snapshot = await getGitStatus(
          executionRoot.workspaceId,
          executionRoot.worktreePath,
        );
        if (
          ctx.gens.root !== expectedRootGen ||
          ctx.gens.status !== expectedStatusGen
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
          ctx.gens.root !== expectedRootGen ||
          ctx.gens.status !== expectedStatusGen
        ) {
          return;
        }
        ctx.set({
          loading: false,
          refreshing: false,
          error: extractErrorMessage(error),
        });
      }
    },

    // Refreshes Git status for the currently bound execution root, optionally invalidating cached diffs.
    refreshStatus: async (options?: {
      silent?: boolean;
      invalidateDiffs?: boolean;
    }) => {
      const targetRoot = getCurrentBoundRoot(ctx.get);
      if (!targetRoot) return null;

      const expectedRootGen = ctx.gens.root;
      ctx.gens.status += 1;
      const expectedStatusGen = ctx.gens.status;
      const invalidate = options?.invalidateDiffs ?? true;

      if (!options?.silent) {
        ctx.set({ refreshing: true, error: null });
      }

      try {
        const snapshot = await getGitStatus(
          targetRoot.workspaceId,
          targetRoot.worktreePath,
        );
        if (
          ctx.gens.root !== expectedRootGen ||
          ctx.gens.status !== expectedStatusGen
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
          ctx.gens.root !== expectedRootGen ||
          ctx.gens.status !== expectedStatusGen
        ) {
          return null;
        }
        ctx.set({
          loading: false,
          refreshing: false,
          error: extractErrorMessage(error),
        });
        return null;
      }
    },

    // Reacts to backend `.git` watcher notifications strictly matching the bound execution root.
    handleGitChangedEvent: async (event: {
      workspaceId: string;
      worktreePath?: string | null;
      executionRootKey?: string | null;
    }) => {
      if (!matchesExecutionRootEvent(getCurrentBoundRoot(ctx.get), event)) {
        return;
      }
      await ctx.get().refreshStatus({ silent: true, invalidateDiffs: true });
    },

    // Commits a refreshed snapshot produced by sibling Git flows only when it matches the bound execution root.
    applyExternalSnapshot: async (snapshot: GitStatusSnapshot) => {
      const targetRoot = getCurrentBoundRoot(ctx.get);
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
      ctx.gens.root += 1;
      ctx.gens.status += 1;
      ctx.gens.diff += 1;
      ctx.set({ ...INITIAL_WORKSPACE_GIT_STATE });
    },
  };
}

// Builds scope selection and diff view preference actions.
function createGitSelectionAndViewActions(
  ctx: GitStoreRuntimeContext,
  loadDiffForSelection: DiffLoader,
) {
  return {
    // Switches the Changes pane list between `unstaged` and `staged`, reconciling selection and diff.
    setActiveSource: async (source: GitDiffScope) => {
      const targetRoot = getCurrentBoundRoot(ctx.get);
      const currentPath = ctx.get().selectedPath;
      const nextEntries = entriesForScope(ctx.get().status, source);
      const nextSelectedPath = reconcileSelection(nextEntries, currentPath);

      ctx.set({
        activeSource: source,
        selectedPath: nextSelectedPath,
        selectedScope: source,
      });

      if (!targetRoot) return;
      await loadDiffForSelection(targetRoot, nextSelectedPath, source);
    },

    // Selects one changed file path in the specified scope and lazily loads its single-file diff.
    selectChange: async (path: string | null, scope?: GitDiffScope) => {
      const targetRoot = getCurrentBoundRoot(ctx.get);
      const nextScope = scope ?? ctx.get().activeSource;
      ctx.set({
        activeSource: nextScope,
        selectedPath: path,
        selectedScope: nextScope,
      });
      if (!targetRoot) return;
      await loadDiffForSelection(targetRoot, path, nextScope);
    },

    // Switches `<CodeView>` between unified and split diff presentation.
    setDiffStyle: (diffStyle: GitDiffViewStyle) => ctx.set({ diffStyle }),

    // Toggles soft line wrapping temporarily for the current Changes diff session without mutating global defaults.
    toggleWrapLines: () =>
      ctx.set((state) => {
        const current =
          state.wrapLinesOverride ??
          useSettingsStore.getState().settings.codeWordWrap;
        const next = !current;
        return { wrapLines: next, wrapLinesOverride: next };
      }),

    // Dismisses any inline staging/unstaging error or diverged-pull prompt.
    dismissMutationError: () => {
      ctx.set({ mutationError: null, remoteSyncDiverged: false });
    },

    // Dismisses the inline diverged-branch pull strategy banner.
    dismissRemoteSyncDiverged: () => {
      ctx.set({ remoteSyncDiverged: false, mutationError: null });
    },
  };
}

// Runs a cancellable remote fetch/pull independently of local staging/commit mutations.
function createRemoteSyncRunner(
  ctx: GitStoreRuntimeContext,
  commitSnapshot: SnapshotCommitter,
): RemoteSyncRunner {
  return async (kind, execute) => {
    const targetRoot = getCurrentBoundRoot(ctx.get);
    if (!targetRoot || ctx.get().remoteSyncing !== null) return null;

    const expectedRootGen = ctx.gens.root;
    const operationId = createRemoteSyncOperationId();
    ctx.set({
      remoteSyncing: kind,
      cancellingRemoteSync: false,
      activeRemoteSyncOperationId: operationId,
      remoteSyncDiverged: false,
      mutationError: null,
    });

    try {
      const result = await execute(targetRoot, operationId);
      if (ctx.gens.root !== expectedRootGen) return null;
      const isDiverged = kind === "pull" && result.status === "diverged";
      const hasConflicts =
        result.status === "conflict" ||
        (!result.ok && result.snapshot.summary.conflictedCount > 0);
      ctx.set({
        remoteSyncing: null,
        cancellingRemoteSync: false,
        activeRemoteSyncOperationId: null,
        remoteSyncDiverged: isDiverged,
        mutationError:
          !result.ok && result.status !== "cancelled"
            ? resolveRemoteSyncErrorMessage(kind, result)
            : null,
        ...(hasConflicts ? { activeSource: "unstaged" as const } : {}),
      });
      await commitSnapshot(targetRoot, result.snapshot, {
        bumpRevision: true,
        clearDiffCache: true,
        reloadDiff: true,
      });
      return result;
    } catch (error) {
      if (ctx.gens.root !== expectedRootGen) return null;
      ctx.set({
        remoteSyncing: null,
        cancellingRemoteSync: false,
        activeRemoteSyncOperationId: null,
        remoteSyncDiverged: false,
        mutationError: extractErrorMessage(error),
      });
      return null;
    }
  };
}

// Builds staging, discarding, stash, and remote sync mutation actions.
function createGitMutationActions(
  ctx: GitStoreRuntimeContext,
  runStatusMutation: StatusMutationRunner,
  runRemoteSync: RemoteSyncRunner,
) {
  return {
    // Stages one or more execution-root files.
    stageFiles: (paths: string[]) =>
      paths.length === 0
        ? Promise.resolve(false)
        : runStatusMutation((root) =>
            stageGitFiles({
              workspaceId: root.workspaceId,
              worktreePath: root.worktreePath,
              paths,
            }),
          ),

    // Unstages one or more execution-root files.
    unstageFiles: (paths: string[]) =>
      paths.length === 0
        ? Promise.resolve(false)
        : runStatusMutation((root) =>
            unstageGitFiles({
              workspaceId: root.workspaceId,
              worktreePath: root.worktreePath,
              paths,
            }),
          ),

    // Discards unstaged working-tree edits (or deletes untracked files) for the specified paths.
    discardFiles: (paths: string[]) =>
      paths.length === 0
        ? Promise.resolve(false)
        : runStatusMutation((root) =>
            discardGitFiles({
              workspaceId: root.workspaceId,
              worktreePath: root.worktreePath,
              paths,
            }),
          ),

    // Saves working-tree modifications onto the Git stash stack.
    stashPush: (options?: {
      message?: string | null;
      includeUntracked?: boolean;
    }) =>
      runStatusMutation((root) =>
        stashPushGitChanges({
          workspaceId: root.workspaceId,
          worktreePath: root.worktreePath,
          message: options?.message ?? null,
          includeUntracked: options?.includeUntracked ?? true,
        }),
      ),

    // Pops the latest Git stash entry onto the bound execution root.
    stashPop: () =>
      runStatusMutation((root) =>
        stashPopGitChanges({
          workspaceId: root.workspaceId,
          worktreePath: root.worktreePath,
        }),
      ),

    // Fetches remote refs with `--prune` for the bound execution root without blocking local staging.
    fetchRemote: () =>
      runRemoteSync("fetch", (root, operationId) =>
        fetchGitRemote({
          workspaceId: root.workspaceId,
          worktreePath: root.worktreePath,
          operationId,
        }),
      ),

    // Pulls the current branch using the requested integration strategy (`ff_only`, `merge`, or `rebase`).
    pullRemote: (strategy?: GitPullStrategy) =>
      runRemoteSync("pull", (root, operationId) =>
        pullGitRemote({
          workspaceId: root.workspaceId,
          worktreePath: root.worktreePath,
          operationId,
          ...(strategy ? { strategy } : {}),
        }),
      ),

    // Requests cancellation of the currently active fetch/pull remote sync operation.
    cancelRemoteSync: async () => {
      const state = ctx.get();
      if (
        state.remoteSyncing === null ||
        !state.activeRemoteSyncOperationId ||
        state.cancellingRemoteSync
      ) {
        return false;
      }
      ctx.set({ cancellingRemoteSync: true });
      try {
        return await cancelGitRemoteSync(state.activeRemoteSyncOperationId);
      } catch {
        ctx.set({ cancellingRemoteSync: false });
        return false;
      }
    },

    // Stages every currently unstaged file in the bound execution root.
    stageAll: () => {
      const paths = (ctx.get().status?.unstaged ?? []).map(
        (entry) => entry.path,
      );
      return ctx.get().stageFiles(paths);
    },

    // Unstages every currently staged file in the bound execution root.
    unstageAll: () => {
      const paths = (ctx.get().status?.staged ?? []).map((entry) => entry.path);
      return ctx.get().unstageFiles(paths);
    },
  };
}

// Creates an isolated execution-root Git store with a bounded LRU diff cache.
export function createWorkspaceGitStore(
  maxCachedDiffs: number = MAX_CACHED_GIT_DIFFS,
) {
  const gens = { root: 0, status: 0, diff: 0 };

  return createStore<WorkspaceGitStoreState>((set, get) => {
    const ctx: GitStoreRuntimeContext = {
      set,
      get,
      maxCachedDiffs,
      gens,
    };
    const loadDiffForSelection = createDiffLoader(ctx);
    const commitSnapshot = createSnapshotCommitter(ctx, loadDiffForSelection);
    const runStatusMutation = createStatusMutationRunner(ctx, commitSnapshot);
    const runRemoteSync = createRemoteSyncRunner(ctx, commitSnapshot);

    return {
      ...INITIAL_WORKSPACE_GIT_STATE,
      ...createGitLifecycleActions(ctx, commitSnapshot),
      ...createGitSelectionAndViewActions(ctx, loadDiffForSelection),
      ...createGitMutationActions(ctx, runStatusMutation, runRemoteSync),
    };
  });
}

/** Singleton execution-root Git store shared across Changes pane, Files tree, Branch Switcher, and Commit dialog. */
export const workspaceGitStore = createWorkspaceGitStore(MAX_CACHED_GIT_DIFFS);

// React selector hook bound to the shared singleton `workspaceGitStore`.
export function useWorkspaceGitStore<T>(
  selector: (state: WorkspaceGitStoreState) => T,
): T {
  return useStore(workspaceGitStore, selector);
}
