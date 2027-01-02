/**
 * Stateful view-model store & hook for the read-only `Branch vs Base` cumulative diff view.
 * Loads `merge-base(base, HEAD)..HEAD` changed files lazily when active, applies the shared
 * test-file filter, maintains a bounded 48-entry LRU diff cache, and cancels stale fetches.
 */
import type {
  GitBranchDiffFilesResult,
  GitChangeEntry,
  GitDiffResult,
} from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { getGitBranchDiffFiles, getGitDiff } from "@/agent/workspaceClient";
import {
  buildGitDiffCacheKey,
  MAX_CACHED_GIT_DIFFS,
} from "@/features/workspace/git/gitModel";
import { extractErrorMessage } from "@/i18n";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import { upsertLruRecord } from "@/lib/utils";
import { filterChangeEntries } from "./changesFilter";

type BoundBranchDiffRoot = Pick<
  ExecutionRootTarget,
  "workspaceId" | "worktreePath" | "rootKey"
>;

export interface GitBranchDiffStoreData {
  root: BoundBranchDiffRoot | null;
  hideTestFiles: boolean;
  result: GitBranchDiffFilesResult | null;
  loading: boolean;
  error: string | null;
  revision: number;
  selectedPath: string | null;
  activeDiff: GitDiffResult | null;
  diffLoading: boolean;
  diffError: string | null;
  diffCache: Record<string, GitDiffResult>;
  diffCacheOrder: string[];
}

export interface GitBranchDiffStoreState extends GitBranchDiffStoreData {
  load: (
    root: BoundBranchDiffRoot | null,
    hideTestFiles: boolean,
  ) => Promise<void>;
  setHideTestFiles: (hideTestFiles: boolean) => Promise<void>;
  selectFile: (path: string | null) => Promise<void>;
  retryDiff: () => Promise<void>;
  reset: () => void;
}

export interface GitBranchDiffState {
  root: BoundBranchDiffRoot | null;
  result: GitBranchDiffFilesResult | null;
  files: GitChangeEntry[];
  visibleFiles: GitChangeEntry[];
  hiddenTestCount: number;
  loading: boolean;
  error: string | null;
  selectedPath: string | null;
  selectedEntry: GitChangeEntry | null;
  activeDiff: GitDiffResult | null;
  diffLoading: boolean;
  diffError: string | null;
  selectFile: (entry: GitChangeEntry) => void;
  clearSelection: () => void;
  retryDiff: () => void;
  refresh: () => void;
}

const INITIAL_BRANCH_DIFF_STATE: GitBranchDiffStoreData = {
  root: null,
  hideTestFiles: false,
  result: null,
  loading: false,
  error: null,
  revision: 0,
  selectedPath: null,
  activeDiff: null,
  diffLoading: false,
  diffError: null,
  diffCache: {},
  diffCacheOrder: [],
};

// Reconciles selected file path against the visible branch-diff entries after filtering or refresh.
function pickSelectedPath(
  entries: readonly GitChangeEntry[],
  currentPath: string | null,
): string | null {
  if (entries.length === 0) return null;
  if (currentPath && entries.some((entry) => entry.path === currentPath)) {
    return currentPath;
  }
  return entries[0]?.path ?? null;
}

interface BranchDiffRuntimeCtx {
  set: StoreApi<GitBranchDiffStoreState>["setState"];
  get: StoreApi<GitBranchDiffStoreState>["getState"];
  maxCachedDiffs: number;
  gens: { root: number; list: number; diff: number };
}

// Loads or serves from bounded LRU cache a single `branch_vs_base` diff with generation guards.
function createBranchDiffContentLoader(ctx: BranchDiffRuntimeCtx) {
  return async (
    root: BoundBranchDiffRoot,
    path: string | null,
    options?: { force?: boolean },
  ) => {
    const expectedRootGen = ctx.gens.root;
    ctx.gens.diff += 1;
    const expectedDiffGen = ctx.gens.diff;

    if (!path) {
      ctx.set({ activeDiff: null, diffLoading: false, diffError: null });
      return;
    }

    const cacheKey = buildGitDiffCacheKey({
      rootKey: root.rootKey,
      revision: ctx.get().revision,
      scope: "branch_vs_base",
      path,
    });
    if (!options?.force) {
      const cached = ctx.get().diffCache[cacheKey];
      if (cached) {
        ctx.set({ activeDiff: cached, diffLoading: false, diffError: null });
        return;
      }
    }

    ctx.set({ diffLoading: true, diffError: null });
    try {
      const diff = await getGitDiff({
        workspaceId: root.workspaceId,
        worktreePath: root.worktreePath,
        path,
        scope: "branch_vs_base",
      });
      if (
        ctx.gens.root !== expectedRootGen ||
        ctx.gens.diff !== expectedDiffGen
      ) {
        return;
      }
      ctx.set((state) => {
        const nextCache = upsertLruRecord(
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
          diffCache: nextCache.record,
          diffCacheOrder: nextCache.order,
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

// Creates an isolated Branch vs Base store with bounded LRU caching and stale-response guards.
export function createGitBranchDiffStore(
  maxCachedDiffs: number = MAX_CACHED_GIT_DIFFS,
) {
  const gens = { root: 0, list: 0, diff: 0 };

  return createStore<GitBranchDiffStoreState>((set, get) => {
    const ctx: BranchDiffRuntimeCtx = { set, get, maxCachedDiffs, gens };
    const loadDiff = createBranchDiffContentLoader(ctx);

    return {
      ...INITIAL_BRANCH_DIFF_STATE,

      load: async (root, hideTestFiles) => {
        const prevRootKey = get().root?.rootKey ?? null;
        const nextRootKey = root?.rootKey ?? null;
        const rootChanged = prevRootKey !== nextRootKey;
        if (rootChanged) {
          gens.root += 1;
        }
        gens.list += 1;
        gens.diff += 1;
        const expectedRootGen = gens.root;
        const expectedListGen = gens.list;

        if (!root) {
          set({ ...INITIAL_BRANCH_DIFF_STATE, hideTestFiles });
          return;
        }

        set((state) => ({
          ...(rootChanged ? INITIAL_BRANCH_DIFF_STATE : state),
          root,
          hideTestFiles,
          loading: true,
          error: null,
        }));

        try {
          const result = await getGitBranchDiffFiles(
            root.workspaceId,
            root.worktreePath,
          );
          if (gens.root !== expectedRootGen || gens.list !== expectedListGen) {
            return;
          }
          const rawFiles = result.available ? result.files : [];
          const { visible } = filterChangeEntries(
            rawFiles,
            get().hideTestFiles,
          );
          const nextSelected = pickSelectedPath(visible, get().selectedPath);
          set((state) => ({
            result,
            loading: false,
            error: null,
            revision: state.revision + 1,
            selectedPath: nextSelected,
            diffCache: {},
            diffCacheOrder: [],
            ...(nextSelected
              ? {}
              : { activeDiff: null, diffLoading: false, diffError: null }),
          }));
          if (nextSelected) {
            await loadDiff(root, nextSelected, { force: true });
          }
        } catch (error) {
          if (gens.root !== expectedRootGen || gens.list !== expectedListGen) {
            return;
          }
          set({ loading: false, error: extractErrorMessage(error) });
        }
      },

      setHideTestFiles: async (hideTestFiles) => {
        const state = get();
        if (state.hideTestFiles === hideTestFiles) return;
        const rawFiles = state.result?.available ? state.result.files : [];
        const { visible } = filterChangeEntries(rawFiles, hideTestFiles);
        const nextSelected = pickSelectedPath(visible, state.selectedPath);
        const selectionChanged = nextSelected !== state.selectedPath;
        set({
          hideTestFiles,
          selectedPath: nextSelected,
          ...(nextSelected
            ? {}
            : { activeDiff: null, diffLoading: false, diffError: null }),
        });
        if (selectionChanged && state.root) {
          await loadDiff(state.root, nextSelected);
        }
      },

      selectFile: async (path) => {
        const root = get().root;
        set({ selectedPath: path });
        if (!root) return;
        await loadDiff(root, path);
      },

      retryDiff: async () => {
        const { root, selectedPath } = get();
        if (!root || !selectedPath) return;
        await loadDiff(root, selectedPath, { force: true });
      },

      reset: () => {
        gens.root += 1;
        gens.list += 1;
        gens.diff += 1;
        set({ ...INITIAL_BRANCH_DIFF_STATE });
      },
    };
  });
}

// Resets cached inactive branch-diff state when switching execution roots or branches.
function resetInactiveBranchDiffIfStale(params: {
  store: StoreApi<GitBranchDiffStoreState>;
  rootKey: string | null;
  branchSignature: string | undefined;
  loadedBranchSigRef: { current: string | undefined };
}): void {
  const { store, rootKey, branchSignature, loadedBranchSigRef } = params;
  const state = store.getState();
  const rootChanged = (state.root?.rootKey ?? null) !== rootKey;
  const branchChanged =
    branchSignature !== undefined &&
    loadedBranchSigRef.current !== undefined &&
    loadedBranchSigRef.current !== branchSignature;
  if (!rootKey || rootChanged || branchChanged) {
    loadedBranchSigRef.current = undefined;
    if (state.root !== null || state.result !== null || state.loading) {
      state.reset();
    }
  }
}

// Subscribes to individual reactive fields of the scoped Branch vs Base store.
function useBranchDiffStoreFields(store: StoreApi<GitBranchDiffStoreState>) {
  const root = useStore(store, (s) => s.root);
  const result = useStore(store, (s) => s.result);
  const loading = useStore(store, (s) => s.loading);
  const error = useStore(store, (s) => s.error);
  const selectedPath = useStore(store, (s) => s.selectedPath);
  const activeDiff = useStore(store, (s) => s.activeDiff);
  const diffLoading = useStore(store, (s) => s.diffLoading);
  const diffError = useStore(store, (s) => s.diffError);
  return {
    root,
    result,
    loading,
    error,
    selectedPath,
    activeDiff,
    diffLoading,
    diffError,
  };
}

// React hook binding a scoped `createGitBranchDiffStore` instance to `WorkspaceChangesPane`.
export function useGitBranchDiff(
  executionRoot: BoundBranchDiffRoot | null,
  active: boolean,
  hideTestFiles: boolean,
  refreshNonce: number,
  branchSignature?: string,
): GitBranchDiffState {
  const storeRef = useRef<StoreApi<GitBranchDiffStoreState> | null>(null);
  if (!storeRef.current) {
    storeRef.current = createGitBranchDiffStore(MAX_CACHED_GIT_DIFFS);
  }
  const store = storeRef.current;
  const fields = useBranchDiffStoreFields(store);

  const rootKey = executionRoot?.rootKey ?? null;
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const hideTestFilesRef = useRef(hideTestFiles);
  hideTestFilesRef.current = hideTestFiles;
  const loadedBranchSigRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    void refreshNonce;
    if (!active) {
      resetInactiveBranchDiffIfStale({
        store,
        rootKey,
        branchSignature,
        loadedBranchSigRef,
      });
      return;
    }
    const target =
      workspaceId && rootKey ? { workspaceId, worktreePath, rootKey } : null;
    loadedBranchSigRef.current = target ? branchSignature : undefined;
    void store.getState().load(target, hideTestFilesRef.current);
  }, [
    active,
    branchSignature,
    rootKey,
    workspaceId,
    worktreePath,
    refreshNonce,
    store,
  ]);

  useEffect(() => {
    void store.getState().setHideTestFiles(hideTestFiles);
  }, [hideTestFiles, store]);

  const files = useMemo(
    () => (fields.result?.available ? fields.result.files : []),
    [fields.result],
  );
  const filtered = useMemo(
    () => filterChangeEntries(files, hideTestFiles),
    [files, hideTestFiles],
  );
  const selectedEntry = useMemo(
    () =>
      filtered.visible.find((entry) => entry.path === fields.selectedPath) ??
      null,
    [filtered.visible, fields.selectedPath],
  );
  const selectFile = useCallback(
    (entry: GitChangeEntry) => void store.getState().selectFile(entry.path),
    [store],
  );
  const clearSelection = useCallback(
    () => void store.getState().selectFile(null),
    [store],
  );
  const retryDiff = useCallback(
    () => void store.getState().retryDiff(),
    [store],
  );
  const refresh = useCallback(() => {
    const target =
      workspaceId && rootKey ? { workspaceId, worktreePath, rootKey } : null;
    loadedBranchSigRef.current = target ? branchSignature : undefined;
    void store.getState().load(target, hideTestFilesRef.current);
  }, [branchSignature, rootKey, store, workspaceId, worktreePath]);

  return {
    ...fields,
    files,
    visibleFiles: filtered.visible,
    hiddenTestCount: filtered.hiddenCount,
    selectedEntry,
    selectFile,
    clearSelection,
    retryDiff,
    refresh,
  };
}
