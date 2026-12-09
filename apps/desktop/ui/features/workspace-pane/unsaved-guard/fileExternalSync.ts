/**
 * Multi-signal external synchronization controller and shell-level React hook for execution-root file tabs.
 * Keeps directory watching, window-focus recheck, and Agent turn-terminal recheck active at the
 * app shell level whenever an execution root has open/dirty file tabs—even while the Files pane is
 * collapsed or switched to Changes—and unions with expanded tree folders whenever `WorkspaceFilesPane`
 * is mounted. Filters incoming watcher events strictly by `ExecutionRoot` identity so stale events
 * from sibling worktrees never refresh the active view.
 */

import type { WorkspaceDirectoriesChangedEvent } from "@pamu/contracts";
import { useEffect } from "react";
import type { StoreApi } from "zustand";
import {
  onWorkspaceDirectoriesChanged,
  watchWorkspaceDirectories,
} from "@/agent/client";
import { createWorkspaceExternalChangeSubscription } from "@/features/workspaces/workspaceExternalChange";
import {
  type ExecutionRootTarget,
  matchesExecutionRootEvent,
  normalizeExecutionRootPathKey,
} from "@/lib/executionRoot";
import type { WorkspaceFileEditorStoreState } from "../file-editor/fileEditorModel";
import { useWorkspaceFileEditorStore } from "../file-editor/fileEditorStore";
import {
  computeTabsToRefreshOnWatchEvent,
  getParentRelativeDir,
  getWatchedWorkspaceDirs,
  MAX_WATCHED_EXPANDED_DIRS,
} from "../file-tree/fileTreeModel";

export interface WorkspaceFileExternalSyncControllerParams {
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
  >;
  editorStore: StoreApi<WorkspaceFileEditorStoreState>;
  getExpandedDirs: () => ReadonlySet<string>;
  /** Returns whether the file tree UI is currently mounted (defaults to true for standalone controllers). */
  isTreeMounted?: () => boolean;
  onWatchDirsChanged?: (relativeDirs: readonly string[]) => void;
  onFullExternalSignal?: () => void;
  watchDirectories?: (params: {
    workspaceId: string | null;
    relativeDirs: string[];
    worktreePath?: string | null;
  }) => Promise<void>;
  subscribeDirectoriesChanged?: (
    listener: (event: WorkspaceDirectoriesChangedEvent) => void,
  ) => Promise<() => void>;
  subscribeWindowFocus?: (listener: () => void) => () => void;
  subscribeTurnTerminal?: (listener: () => void) => () => void;
}

export interface WorkspaceFileExternalSyncController {
  start: () => Promise<void>;
  syncWatchedDirs: () => Promise<void>;
  flushPendingRechecks: () => Promise<void>;
  dispose: () => void;
}

export interface FileTreeSyncBridgeCallbacks {
  getExpandedDirs: () => ReadonlySet<string>;
  onWatchDirsChanged: (relativeDirs: readonly string[]) => void;
  onFullExternalSignal: () => void;
}

const EMPTY_DIR_SET: ReadonlySet<string> = new Set();
const activeTreeBridgeByRoot = new Map<string, FileTreeSyncBridgeCallbacks>();
const activeShellControllerByRoot = new Map<
  string,
  WorkspaceFileExternalSyncController
>();
const executionRootKeyByRoot = new Map<string, string>();

// Computes the bounded watch registration payload based on mounted tree folders and open/dirty file tabs.
export function computeWorkspaceWatchTarget(params: {
  workspaceId: string;
  worktreePath?: string | null;
  treeMounted: boolean;
  expandedDirs: ReadonlySet<string>;
  openFilePaths: readonly string[];
  dirtyFilePaths: readonly string[];
  maxWatched?: number;
}): {
  workspaceId: string | null;
  worktreePath: string | null;
  relativeDirs: string[];
} {
  const {
    workspaceId,
    worktreePath = null,
    treeMounted,
    expandedDirs,
    openFilePaths,
    dirtyFilePaths,
  } = params;
  if (treeMounted) {
    return {
      workspaceId,
      worktreePath,
      relativeDirs: getWatchedWorkspaceDirs({
        expandedDirs,
        openFilePaths,
        dirtyFilePaths,
        maxWatched: params.maxWatched,
      }),
    };
  }

  if (openFilePaths.length === 0 && dirtyFilePaths.length === 0) {
    return { workspaceId: null, worktreePath: null, relativeDirs: [] };
  }

  const limit = Math.max(1, params.maxWatched ?? MAX_WATCHED_EXPANDED_DIRS);
  const ordered: string[] = [];
  const seen = new Set<string>();
  // Appends sorted unique parent directories of the provided file paths up to the bounded watch limit.
  const appendSortedParents = (paths: readonly string[]) => {
    const parents = paths
      .map(getParentRelativeDir)
      .sort((left, right) => left.localeCompare(right));
    for (const parent of parents) {
      if (ordered.length >= limit) return;
      if (seen.has(parent)) continue;
      seen.add(parent);
      ordered.push(parent);
    }
  };
  appendSortedParents(dirtyFilePaths);
  appendSortedParents(openFilePaths);

  return { workspaceId, worktreePath, relativeDirs: ordered };
}

// Registers the mounted file tree's callbacks for `rootKey` so the shell controller unions expanded dirs.
export function registerActiveFileTreeSyncBridge(
  rootKey: string,
  callbacks: FileTreeSyncBridgeCallbacks,
): () => void {
  activeTreeBridgeByRoot.set(rootKey, callbacks);
  void activeShellControllerByRoot.get(rootKey)?.syncWatchedDirs();
  return () => {
    if (activeTreeBridgeByRoot.get(rootKey) === callbacks) {
      activeTreeBridgeByRoot.delete(rootKey);
      void activeShellControllerByRoot.get(rootKey)?.syncWatchedDirs();
    }
  };
}

// Notifies the active shell sync controller that the mounted file tree's expanded directory set changed.
export function notifyFileTreeExpandedDirsChanged(rootKey: string): void {
  void activeShellControllerByRoot.get(rootKey)?.syncWatchedDirs();
}

// Immediately notifies any mounted file tree matching `rootKey` or `executionRoot` to refresh changed directories.
export function notifyFileTreeDirsChanged(params: {
  executionRoot: string;
  rootKey?: string | null;
  relativeDirs: readonly string[];
}): void {
  if (params.relativeDirs.length === 0) return;
  if (params.rootKey) {
    const direct = activeTreeBridgeByRoot.get(params.rootKey);
    if (direct) {
      direct.onWatchDirsChanged(params.relativeDirs);
      return;
    }
  }
  const normalizedTarget = normalizeExecutionRootPathKey(params.executionRoot);
  if (!normalizedTarget) return;
  for (const [candidateRootKey, boundExecKey] of executionRootKeyByRoot) {
    if (boundExecKey !== normalizedTarget) continue;
    activeTreeBridgeByRoot
      .get(candidateRootKey)
      ?.onWatchDirsChanged(params.relativeDirs);
  }
}

// Creates a lifecycle-managed multi-signal external sync bridge for one active execution root.
export function createWorkspaceFileExternalSyncController(
  params: WorkspaceFileExternalSyncControllerParams,
): WorkspaceFileExternalSyncController {
  const {
    executionRoot,
    editorStore,
    getExpandedDirs,
    isTreeMounted = () => true,
    onWatchDirsChanged,
    onFullExternalSignal,
    watchDirectories = watchWorkspaceDirectories,
    subscribeDirectoriesChanged = onWorkspaceDirectoriesChanged,
    subscribeWindowFocus,
    subscribeTurnTerminal,
  } = params;
  const { workspaceId, worktreePath, rootKey } = executionRoot;

  let started = false;
  let disposed = false;
  let lastWatchedKey: string | null = null;
  let unsubEditorStore: (() => void) | null = null;
  const pendingRechecks = new Set<Promise<void>>();

  // Tracks an in-flight silent tab recheck so callers and tests can await settlement deterministically.
  const trackRecheck = (promise: Promise<void>) => {
    pendingRechecks.add(promise);
    void promise.finally(() => {
      pendingRechecks.delete(promise);
    });
  };

  // Recomputes and publishes the bounded watched directory target whenever tree or open/dirty sets change.
  const syncWatchedDirs = async (): Promise<void> => {
    if (disposed) return;
    const state = editorStore.getState();
    const target = computeWorkspaceWatchTarget({
      workspaceId,
      worktreePath,
      treeMounted: isTreeMounted(),
      expandedDirs: getExpandedDirs(),
      openFilePaths: state.getOpenAndDirtyPathsForRoot(rootKey),
      dirtyFilePaths: state.getDirtyPathsForRoot(rootKey),
    });
    const nextKey = target.workspaceId
      ? `${rootKey}\u0000${target.relativeDirs.join("\u0000")}`
      : "__cleared__";
    if (nextKey === lastWatchedKey) return;
    lastWatchedKey = nextKey;
    try {
      await watchDirectories(target);
    } catch {
      // Allow a subsequent sync pass to retry if the host watcher call failed transiently.
      if (lastWatchedKey === nextKey) {
        lastWatchedKey = null;
      }
    }
  };

  // Handles one debounced directory-change watcher event strictly when it matches this execution root.
  const handleWatchEvent = (event: WorkspaceDirectoriesChangedEvent) => {
    if (disposed || !matchesExecutionRootEvent(executionRoot, event)) return;
    onWatchDirsChanged?.(event.relativeDirs);

    const openPaths = editorStore
      .getState()
      .getOpenAndDirtyPathsForRoot(rootKey);
    const affectedTabs = computeTabsToRefreshOnWatchEvent(
      openPaths,
      event.relativeDirs,
    );
    if (affectedTabs.length > 0) {
      trackRecheck(
        editorStore
          .getState()
          .recheckExecutionRootTabsFromDisk(rootKey, affectedTabs),
      );
    }
  };

  // Handles broad external signals (window focus, Agent turn terminal) by rechecking all open/dirty tabs silently.
  const handleFullSignal = () => {
    if (disposed) return;
    onFullExternalSignal?.();
    trackRecheck(
      editorStore.getState().recheckExecutionRootTabsFromDisk(rootKey),
    );
  };

  const externalSignals =
    createWorkspaceExternalChangeSubscription<WorkspaceDirectoriesChangedEvent>(
      {
        sources: {
          subscribeWindowFocus,
          subscribeTurnMetadata: subscribeTurnTerminal,
          subscribeWatcher: subscribeDirectoriesChanged,
        },
        onSignal: (event) => {
          if (event.kind === "watcher") {
            handleWatchEvent(event.payload);
            return;
          }
          handleFullSignal();
        },
      },
    );

  return {
    // Starts directory watching and subscribes to watcher, window focus, turn-terminal, and store tab changes.
    start: async () => {
      if (disposed || started) return;
      started = true;
      await syncWatchedDirs();
      if (disposed) return;

      unsubEditorStore = editorStore.subscribe(() => {
        void syncWatchedDirs();
      });
      await externalSignals.start();
    },

    syncWatchedDirs,

    // Waits until all triggered background tab recheck passes have settled.
    flushPendingRechecks: async () => {
      while (pendingRechecks.size > 0) {
        await Promise.all([...pendingRechecks]);
      }
    },

    // Releases every active subscription without clearing another execution root's watch registration.
    dispose: () => {
      if (disposed) return;
      disposed = true;
      externalSignals.dispose();
      unsubEditorStore?.();
      unsubEditorStore = null;
    },
  };
}

// Root shell hook keeping open/dirty tab watching and external recheck live for the active execution root.
export function useWorkspaceFileExternalSync(
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
  > | null,
  editorStore: StoreApi<WorkspaceFileEditorStoreState> = useWorkspaceFileEditorStore,
): void {
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? null;
  const executionRootKey = executionRoot?.executionRootKey ?? "";

  useEffect(() => {
    if (!workspaceId || !rootKey) {
      void watchWorkspaceDirectories({
        workspaceId: null,
        worktreePath: null,
        relativeDirs: [],
      }).catch(() => {});
      return;
    }

    const controller = createWorkspaceFileExternalSyncController({
      executionRoot: { workspaceId, worktreePath, rootKey, executionRootKey },
      editorStore,
      isTreeMounted: () => activeTreeBridgeByRoot.has(rootKey),
      getExpandedDirs: () =>
        activeTreeBridgeByRoot.get(rootKey)?.getExpandedDirs() ?? EMPTY_DIR_SET,
      onWatchDirsChanged: (dirs) => {
        activeTreeBridgeByRoot.get(rootKey)?.onWatchDirsChanged(dirs);
      },
      onFullExternalSignal: () => {
        activeTreeBridgeByRoot.get(rootKey)?.onFullExternalSignal();
      },
    });
    activeShellControllerByRoot.set(rootKey, controller);
    const normalizedExecKey = normalizeExecutionRootPathKey(
      executionRootKey || worktreePath || "",
    );
    if (normalizedExecKey) {
      executionRootKeyByRoot.set(rootKey, normalizedExecKey);
    }
    void controller.start();

    return () => {
      if (activeShellControllerByRoot.get(rootKey) === controller) {
        activeShellControllerByRoot.delete(rootKey);
        executionRootKeyByRoot.delete(rootKey);
      }
      controller.dispose();
    };
  }, [editorStore, executionRootKey, rootKey, workspaceId, worktreePath]);

  // Releases OS directory watches cleanly if the entire app shell unmounts.
  useEffect(
    () => () => {
      void watchWorkspaceDirectories({
        workspaceId: null,
        worktreePath: null,
        relativeDirs: [],
      }).catch(() => {});
    },
    [],
  );
}
