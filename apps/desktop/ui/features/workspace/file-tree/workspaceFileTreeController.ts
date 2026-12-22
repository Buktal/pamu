/**
 * React-free headless directory-loading state machine for the lazy-loaded execution-root file tree.
 * Owns execution-root-switch generation cancellation, per-directory monotonic request versioning,
 * lazy expand/collapse, manual & watcher-driven refresh with pruning, and sequential ancestor reveal.
 */
import type {
  WorkspaceDirectoryListing,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { createStore, type StoreApi } from "zustand/vanilla";
import { listWorkspaceDirectory } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import {
  applyDirectoryError,
  applyDirectoryListing,
  computeDirsToRefreshOnWatchEvent,
  createEmptyFileTreeState,
  getAncestorDirs,
  getVisibleLoadedDirs,
  markDirectoryLoading,
  normalizeRelativePath,
  toggleExpandedDirectorySet,
  type WorkspaceFileTreeState,
} from "./fileTreeModel";

export interface RevealTarget {
  path: string;
  nonce: number;
}

export interface WorkspaceFileTreeTransport {
  listWorkspaceDirectory(params: {
    workspaceId: string;
    relativeDir: string | null;
    worktreePath?: string | null;
  }): Promise<WorkspaceDirectoryListing>;
}

export interface WorkspaceFileTreeControllerCallbacks {
  onSelectFile?: (relativePath: string) => void;
  onFilesRefreshed?: () => void;
  onRefreshPreviews?: (rootKey: string) => Promise<void> | void;
  onExpandedDirsChanged?: (rootKey: string) => void;
}

export interface WorkspaceFileTreeControllerOptions
  extends WorkspaceFileTreeControllerCallbacks {
  transport?: WorkspaceFileTreeTransport;
  initialExecutionRoot?: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey"
  > | null;
  /** Optional dynamic callback accessor used by thin React bindings to avoid recreating the controller. */
  getCallbacks?: () => WorkspaceFileTreeControllerCallbacks;
}

export interface WorkspaceFileTreeControllerState {
  tree: WorkspaceFileTreeState;
  isRefreshing: boolean;
  revealTarget: RevealTarget | null;
  bindExecutionRoot: (
    executionRoot: Pick<
      ExecutionRootTarget,
      "workspaceId" | "worktreePath" | "rootKey"
    > | null,
  ) => Promise<void>;
  loadDirectory: (
    targetRoot: Pick<
      ExecutionRootTarget,
      "workspaceId" | "worktreePath" | "rootKey"
    >,
    relativeDir: string,
    options?: {
      force?: boolean;
      silent?: boolean;
      expectedGeneration?: number;
    },
  ) => Promise<boolean>;
  refreshDirectories: (
    dirs: readonly string[],
    silent: boolean,
  ) => Promise<void>;
  refreshAll: () => Promise<void>;
  handleWatchDirsChanged: (changedDirs: readonly string[]) => Promise<void>;
  handleFullExternalSignal: () => Promise<void>;
  setExpandedDirs: (next: Set<string>) => void;
  toggleDirectory: (relativeDir: string) => void;
  selectPath: (relativePath: string) => void;
  revealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
  dispose: () => void;
}

export type WorkspaceFileTreeController =
  StoreApi<WorkspaceFileTreeControllerState>;

type BoundTreeRoot = Pick<
  ExecutionRootTarget,
  "workspaceId" | "worktreePath" | "rootKey"
>;

interface FileTreeControllerContext {
  set: StoreApi<WorkspaceFileTreeControllerState>["setState"];
  get: StoreApi<WorkspaceFileTreeControllerState>["getState"];
  transport: WorkspaceFileTreeTransport;
  dirRequestVersion: Map<string, number>;
  getGeneration: () => number;
  bumpGeneration: () => number;
  resolveCallbacks: () => WorkspaceFileTreeControllerCallbacks;
}

const defaultTransport: WorkspaceFileTreeTransport = {
  listWorkspaceDirectory,
};

// Resolves the currently bound execution root target from tree state, or null when unbound.
function getCurrentBoundRoot(
  get: StoreApi<WorkspaceFileTreeControllerState>["getState"],
): BoundTreeRoot | null {
  const { workspaceId, worktreePath, rootKey } = get().tree;
  if (!workspaceId || !rootKey) return null;
  return { workspaceId, worktreePath, rootKey };
}

// Builds the lazy single-directory loader with generation and per-directory request versioning guards.
function createLoadDirectoryAction(
  ctx: FileTreeControllerContext,
): WorkspaceFileTreeControllerState["loadDirectory"] {
  return async (targetRoot, relativeDir, loadOptions) => {
    const dir = normalizeRelativePath(relativeDir);
    const expectedGen = loadOptions?.expectedGeneration ?? ctx.getGeneration();
    if (ctx.getGeneration() !== expectedGen) return false;

    const current = ctx.get().tree;
    if (
      !loadOptions?.force &&
      (current.loadedDirs.has(dir) || current.loadingDirs.has(dir))
    ) {
      return true;
    }

    const nextVersion = (ctx.dirRequestVersion.get(dir) ?? 0) + 1;
    ctx.dirRequestVersion.set(dir, nextVersion);

    if (!loadOptions?.silent) {
      ctx.set((prev) => ({
        tree: markDirectoryLoading(prev.tree, dir),
      }));
    }

    try {
      const listing = await ctx.transport.listWorkspaceDirectory({
        workspaceId: targetRoot.workspaceId,
        worktreePath: targetRoot.worktreePath,
        relativeDir: dir.length > 0 ? dir : null,
      });
      if (
        ctx.getGeneration() !== expectedGen ||
        ctx.dirRequestVersion.get(dir) !== nextVersion
      ) {
        return false;
      }
      const prevExpandedSize = ctx.get().tree.expandedDirs.size;
      ctx.set((prev) => ({
        tree: applyDirectoryListing(prev.tree, listing),
      }));
      if (ctx.get().tree.expandedDirs.size !== prevExpandedSize) {
        ctx.resolveCallbacks().onExpandedDirsChanged?.(targetRoot.rootKey);
      }
      return true;
    } catch (error) {
      if (
        ctx.getGeneration() !== expectedGen ||
        ctx.dirRequestVersion.get(dir) !== nextVersion
      ) {
        return false;
      }
      ctx.set((prev) => ({
        tree: applyDirectoryError(
          prev.tree,
          dir,
          extractErrorMessage(error) ?? String(error),
        ),
      }));
      return false;
    }
  };
}

// Builds manual, watcher-driven, and external-signal refresh actions for loaded directories.
function createRefreshActions(
  ctx: FileTreeControllerContext,
  loadDirectory: WorkspaceFileTreeControllerState["loadDirectory"],
) {
  const refreshDirectories: WorkspaceFileTreeControllerState["refreshDirectories"] =
    async (dirs, silent) => {
      const bound = getCurrentBoundRoot(ctx.get);
      if (!bound || dirs.length === 0) return;
      const gen = ctx.getGeneration();
      if (!silent) {
        ctx.set({ isRefreshing: true });
      }
      try {
        await Promise.all(
          dirs.map((dir) =>
            loadDirectory(bound, dir, {
              force: true,
              silent,
              expectedGeneration: gen,
            }),
          ),
        );
        if (ctx.getGeneration() === gen) {
          ctx.resolveCallbacks().onFilesRefreshed?.();
        }
      } finally {
        if (!silent && ctx.getGeneration() === gen) {
          ctx.set({ isRefreshing: false });
        }
      }
    };

  return {
    refreshDirectories,

    // Refreshes all currently visible loaded directories (root + expanded folders) and silently rechecks open tabs.
    refreshAll: async () => {
      const currentTree = ctx.get().tree;
      const rootKey = currentTree.rootKey;
      const visibleDirs = getVisibleLoadedDirs(
        currentTree.loadedDirs,
        currentTree.expandedDirs,
      );
      const targets = visibleDirs.length > 0 ? visibleDirs : [""];
      await refreshDirectories(targets, false);
      if (rootKey) {
        await Promise.resolve(
          ctx.resolveCallbacks().onRefreshPreviews?.(rootKey),
        ).catch(() => {});
      }
    },

    // Silently refreshes only visible loaded directories matching an incoming filesystem watcher event.
    handleWatchDirsChanged: async (changedDirs: readonly string[]) => {
      const currentTree = ctx.get().tree;
      const targets = computeDirsToRefreshOnWatchEvent(
        currentTree.loadedDirs,
        currentTree.expandedDirs,
        changedDirs,
      );
      if (targets.length > 0) {
        await refreshDirectories(targets, true);
      }
    },

    // Silently refreshes all visible loaded directories on broad external signals (window focus, turn terminal).
    handleFullExternalSignal: async () => {
      const currentTree = ctx.get().tree;
      const visibleDirs = getVisibleLoadedDirs(
        currentTree.loadedDirs,
        currentTree.expandedDirs,
      );
      if (visibleDirs.length > 0) {
        await refreshDirectories(visibleDirs, true);
      }
    },
  };
}

// Builds expand/collapse, path selection, and sequential ancestor-reveal actions.
function createSelectionAndRevealActions(
  ctx: FileTreeControllerContext,
  loadDirectory: WorkspaceFileTreeControllerState["loadDirectory"],
) {
  const setExpandedDirs: WorkspaceFileTreeControllerState["setExpandedDirs"] = (
    next,
  ) => {
    const normalized = new Set<string>();
    for (const item of next) {
      const clean = normalizeRelativePath(item);
      if (clean) normalized.add(clean);
    }
    const prevTree = ctx.get().tree;
    const newlyExpanded: string[] = [];
    for (const dir of normalized) {
      if (!prevTree.expandedDirs.has(dir)) {
        newlyExpanded.push(dir);
      }
    }

    ctx.set((prev) => ({
      tree: {
        ...prev.tree,
        expandedDirs: normalized,
      },
    }));

    const bound = getCurrentBoundRoot(ctx.get);
    if (!bound) return;
    ctx.resolveCallbacks().onExpandedDirsChanged?.(bound.rootKey);
    const gen = ctx.getGeneration();
    for (const dir of newlyExpanded) {
      void loadDirectory(bound, dir, { expectedGeneration: gen });
    }
  };

  return {
    setExpandedDirs,

    // Toggles a single directory between expanded and collapsed, lazily fetching children on first open.
    toggleDirectory: (relativeDir: string) => {
      const clean = normalizeRelativePath(relativeDir);
      if (!clean) return;
      setExpandedDirs(
        toggleExpandedDirectorySet(ctx.get().tree.expandedDirs, clean),
      );
    },

    // Selects a node path and clears any stale transient search highlight.
    selectPath: (relativePath: string) => {
      const clean = normalizeRelativePath(relativePath);
      ctx.set((prev) => ({
        tree: {
          ...prev.tree,
          selectedPath: clean,
          highlightedPath: null,
        },
      }));
    },

    // Sequentially loads and expands every unloaded ancestor for a match, highlights it, and opens files.
    revealMatch: async (entry: WorkspaceFileEntry) => {
      const bound = getCurrentBoundRoot(ctx.get);
      if (!bound) return;
      const gen = ctx.getGeneration();
      const target = normalizeRelativePath(entry.relativePath);
      const ancestors = getAncestorDirs(target);

      for (const dir of ancestors) {
        if (ctx.getGeneration() !== gen) return;
        if (!ctx.get().tree.loadedDirs.has(dir)) {
          await loadDirectory(bound, dir, { expectedGeneration: gen });
        }
      }
      if (ctx.getGeneration() !== gen) return;

      ctx.set((prev) => {
        const nextExpanded = new Set(prev.tree.expandedDirs);
        for (const dir of ancestors) {
          if (dir.length > 0) {
            nextExpanded.add(dir);
          }
        }
        return {
          tree: {
            ...prev.tree,
            expandedDirs: nextExpanded,
            selectedPath: target,
            highlightedPath: target,
          },
          revealTarget: {
            path: target,
            nonce: (prev.revealTarget?.nonce ?? 0) + 1,
          },
        };
      });
      ctx.resolveCallbacks().onExpandedDirsChanged?.(bound.rootKey);

      if (entry.kind === "file") {
        ctx.resolveCallbacks().onSelectFile?.(target);
      }
    },
  };
}

// Creates a testable, React-free headless controller managing lazy directory loading and reveal orchestration.
export function createWorkspaceFileTreeController(
  options: WorkspaceFileTreeControllerOptions = {},
): WorkspaceFileTreeController {
  const transport = options.transport ?? defaultTransport;
  let generation = 0;
  const dirRequestVersion = new Map<string, number>();

  // Resolves the latest callback hooks from either a dynamic accessor or static constructor options.
  const resolveCallbacks = (): WorkspaceFileTreeControllerCallbacks =>
    options.getCallbacks ? options.getCallbacks() : options;

  return createStore<WorkspaceFileTreeControllerState>((set, get) => {
    const ctx: FileTreeControllerContext = {
      set,
      get,
      transport,
      dirRequestVersion,
      getGeneration: () => generation,
      bumpGeneration: () => {
        generation += 1;
        return generation;
      },
      resolveCallbacks,
    };

    const loadDirectory = createLoadDirectoryAction(ctx);
    const refreshActions = createRefreshActions(ctx, loadDirectory);
    const selectionActions = createSelectionAndRevealActions(
      ctx,
      loadDirectory,
    );

    return {
      tree: createEmptyFileTreeState(options.initialExecutionRoot ?? null),
      isRefreshing: false,
      revealTarget: null,

      // Resets tree state, invalidates prior in-flight fetches, loads the new root directory, and rechecks open tabs.
      bindExecutionRoot: async (executionRoot) => {
        const gen = ctx.bumpGeneration();
        dirRequestVersion.clear();
        set({
          tree: createEmptyFileTreeState(executionRoot),
          isRefreshing: false,
          revealTarget: null,
        });

        if (!executionRoot) return;

        await loadDirectory(executionRoot, "", {
          force: true,
          expectedGeneration: gen,
        });
      },

      loadDirectory,
      ...refreshActions,
      ...selectionActions,

      // Invalidates all in-flight directory loads and reveals when the owning view unmounts.
      dispose: () => {
        ctx.bumpGeneration();
        dirRequestVersion.clear();
      },
    };
  });
}
