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
  onRecheckExecutionRootTabs?: (rootKey: string) => Promise<void> | void;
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

const defaultTransport: WorkspaceFileTreeTransport = {
  listWorkspaceDirectory,
};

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
    // Resolves the currently bound execution root target from tree state, or null when unbound.
    const currentBoundRoot = (): Pick<
      ExecutionRootTarget,
      "workspaceId" | "worktreePath" | "rootKey"
    > | null => {
      const { workspaceId, worktreePath, rootKey } = get().tree;
      if (!workspaceId || !rootKey) return null;
      return { workspaceId, worktreePath, rootKey };
    };

    // Fetches one directory level lazily while discarding stale responses across root switches or concurrent refreshes.
    const loadDirectory: WorkspaceFileTreeControllerState["loadDirectory"] =
      async (targetRoot, relativeDir, loadOptions) => {
        const dir = normalizeRelativePath(relativeDir);
        const expectedGen = loadOptions?.expectedGeneration ?? generation;
        if (generation !== expectedGen) return false;

        const current = get().tree;
        if (
          !loadOptions?.force &&
          (current.loadedDirs.has(dir) || current.loadingDirs.has(dir))
        ) {
          return true;
        }

        const nextVersion = (dirRequestVersion.get(dir) ?? 0) + 1;
        dirRequestVersion.set(dir, nextVersion);

        if (!loadOptions?.silent) {
          set((prev) => ({
            tree: markDirectoryLoading(prev.tree, dir),
          }));
        }

        try {
          const listing = await transport.listWorkspaceDirectory({
            workspaceId: targetRoot.workspaceId,
            worktreePath: targetRoot.worktreePath,
            relativeDir: dir.length > 0 ? dir : null,
          });
          if (
            generation !== expectedGen ||
            dirRequestVersion.get(dir) !== nextVersion
          ) {
            return false;
          }
          const prevExpandedSize = get().tree.expandedDirs.size;
          set((prev) => ({
            tree: applyDirectoryListing(prev.tree, listing),
          }));
          if (get().tree.expandedDirs.size !== prevExpandedSize) {
            resolveCallbacks().onExpandedDirsChanged?.(targetRoot.rootKey);
          }
          return true;
        } catch (error) {
          if (
            generation !== expectedGen ||
            dirRequestVersion.get(dir) !== nextVersion
          ) {
            return false;
          }
          set((prev) => ({
            tree: applyDirectoryError(
              prev.tree,
              dir,
              extractErrorMessage(error) ?? String(error),
            ),
          }));
          return false;
        }
      };

    // Refreshes a deduplicated list of directories concurrently under the current execution-root generation.
    const refreshDirectories: WorkspaceFileTreeControllerState["refreshDirectories"] =
      async (dirs, silent) => {
        const bound = currentBoundRoot();
        if (!bound || dirs.length === 0) return;
        const gen = generation;
        if (!silent) {
          set({ isRefreshing: true });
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
          if (generation === gen) {
            resolveCallbacks().onFilesRefreshed?.();
          }
        } finally {
          if (!silent && generation === gen) {
            set({ isRefreshing: false });
          }
        }
      };

    // Updates expanded directory keys and lazily loads any newly expanded directories.
    const setExpandedDirs: WorkspaceFileTreeControllerState["setExpandedDirs"] =
      (next) => {
        const normalized = new Set<string>();
        for (const item of next) {
          const clean = normalizeRelativePath(item);
          if (clean) normalized.add(clean);
        }
        const prevTree = get().tree;
        const newlyExpanded: string[] = [];
        for (const dir of normalized) {
          if (!prevTree.expandedDirs.has(dir)) {
            newlyExpanded.push(dir);
          }
        }

        set((prev) => ({
          tree: {
            ...prev.tree,
            expandedDirs: normalized,
          },
        }));

        const bound = currentBoundRoot();
        if (!bound) return;
        resolveCallbacks().onExpandedDirsChanged?.(bound.rootKey);
        const gen = generation;
        for (const dir of newlyExpanded) {
          void loadDirectory(bound, dir, { expectedGeneration: gen });
        }
      };

    return {
      tree: createEmptyFileTreeState(options.initialExecutionRoot ?? null),
      isRefreshing: false,
      revealTarget: null,

      // Resets tree state, invalidates prior in-flight fetches, loads the new root directory, and rechecks open tabs.
      bindExecutionRoot: async (executionRoot) => {
        generation += 1;
        const gen = generation;
        dirRequestVersion.clear();
        set({
          tree: createEmptyFileTreeState(executionRoot),
          isRefreshing: false,
          revealTarget: null,
        });

        if (!executionRoot) return;

        const rootLoad = loadDirectory(executionRoot, "", {
          force: true,
          expectedGeneration: gen,
        });
        const tabRecheck = Promise.resolve(
          resolveCallbacks().onRecheckExecutionRootTabs?.(
            executionRoot.rootKey,
          ),
        ).catch(() => {});
        await Promise.all([rootLoad, tabRecheck]);
      },

      loadDirectory,
      refreshDirectories,

      // Refreshes all currently visible loaded directories (root + expanded folders) and silently rechecks open tabs.
      refreshAll: async () => {
        const currentTree = get().tree;
        const rootKey = currentTree.rootKey;
        const visibleDirs = getVisibleLoadedDirs(
          currentTree.loadedDirs,
          currentTree.expandedDirs,
        );
        const targets = visibleDirs.length > 0 ? visibleDirs : [""];
        await refreshDirectories(targets, false);
        if (rootKey) {
          await Promise.resolve(
            resolveCallbacks().onRecheckExecutionRootTabs?.(rootKey),
          ).catch(() => {});
        }
      },

      // Silently refreshes only visible loaded directories matching an incoming filesystem watcher event.
      handleWatchDirsChanged: async (changedDirs) => {
        const currentTree = get().tree;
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
        const currentTree = get().tree;
        const visibleDirs = getVisibleLoadedDirs(
          currentTree.loadedDirs,
          currentTree.expandedDirs,
        );
        if (visibleDirs.length > 0) {
          await refreshDirectories(visibleDirs, true);
        }
      },

      setExpandedDirs,

      // Toggles a single directory between expanded and collapsed, lazily fetching children on first open.
      toggleDirectory: (relativeDir) => {
        const clean = normalizeRelativePath(relativeDir);
        if (!clean) return;
        setExpandedDirs(
          toggleExpandedDirectorySet(get().tree.expandedDirs, clean),
        );
      },

      // Selects a node path and clears any stale transient search highlight.
      selectPath: (relativePath) => {
        const clean = normalizeRelativePath(relativePath);
        set((prev) => ({
          tree: {
            ...prev.tree,
            selectedPath: clean,
            highlightedPath: null,
          },
        }));
      },

      // Sequentially loads and expands every unloaded ancestor for a match, highlights it, and opens files.
      revealMatch: async (entry) => {
        const bound = currentBoundRoot();
        if (!bound) return;
        const gen = generation;
        const target = normalizeRelativePath(entry.relativePath);
        const ancestors = getAncestorDirs(target);

        for (const dir of ancestors) {
          if (generation !== gen) return;
          if (!get().tree.loadedDirs.has(dir)) {
            await loadDirectory(bound, dir, { expectedGeneration: gen });
          }
        }
        if (generation !== gen) return;

        set((prev) => {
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
        resolveCallbacks().onExpandedDirsChanged?.(bound.rootKey);

        if (entry.kind === "file") {
          resolveCallbacks().onSelectFile?.(target);
        }
      },

      // Invalidates all in-flight directory loads and reveals when the owning view unmounts.
      dispose: () => {
        generation += 1;
        dirRequestVersion.clear();
      },
    };
  });
}
