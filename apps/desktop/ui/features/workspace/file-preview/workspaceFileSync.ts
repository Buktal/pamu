/**
 * Single active execution-root watch binding and observable tree refresh signal.
 * Serializes native watch registrations and refreshes read-only tabs on filesystem, focus, and turn events.
 */
import type { WorkspaceDirectoriesChangedEvent } from "@pamu/contracts";
import { Mutex } from "es-toolkit";
import { useEffect, useMemo } from "react";
import type { StoreApi } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  onWorkspaceDirectoriesChanged,
  watchWorkspaceDirectories,
} from "@/agent/client";
import { invalidateWorkspaceMarkdownImages } from "@/components/markdown";
import {
  computeTabsToRefreshOnWatchEvent,
  getWatchedWorkspaceDirs,
} from "@/features/workspace/file-tree/fileTreeModel";
import {
  createWorkspaceExternalChangeSubscription,
  type WorkspaceExternalChangeSubscription,
  type WorkspaceExternalSignalSources,
} from "@/features/workspace/workspaceExternalChange";
import { extractErrorMessage } from "@/i18n";
import {
  type ExecutionRootTarget,
  matchesExecutionRootEvent,
} from "@/lib/executionRoot";
import { appToast } from "@/state";
import {
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "./filePreviewStore";

interface FileSyncState {
  tree: {
    rootKey: string;
    executionRootKey: string;
    expandedDirs: ReadonlySet<string>;
  } | null;
  refresh: {
    rootKey: string;
    relativeDirs: readonly string[] | null;
    refreshPreviews: boolean;
    nonce: number;
  } | null;
  reset: () => void;
}

export const workspaceFileSyncStore = createStore<FileSyncState>((set) => ({
  tree: null,
  refresh: null,
  // Clears tree/refresh signals and resets native watch deduplication state.
  reset: () => {
    nativeWatches.reset();
    set({ tree: null, refresh: null });
  },
}));

// Binds the single mounted tree's directory state and releases only that binding on unmount.
export function bindWorkspaceFileTree(
  rootKey: string,
  executionRootKey: string,
  expandedDirs: ReadonlySet<string>,
): () => void {
  const tree = { rootKey, executionRootKey, expandedDirs };
  workspaceFileSyncStore.setState({ tree });
  return () => {
    if (workspaceFileSyncStore.getState().tree?.rootKey === rootKey)
      workspaceFileSyncStore.setState({ tree: null });
  };
}

// Publishes expanded folders from the mounted tree without keeping callback registries.
export function setWorkspaceFileTreeExpandedDirs(
  rootKey: string,
  expandedDirs: ReadonlySet<string>,
): void {
  const tree = workspaceFileSyncStore.getState().tree;
  if (tree?.rootKey === rootKey)
    workspaceFileSyncStore.setState({ tree: { ...tree, expandedDirs } });
}

// Publishes a scoped directory or full refresh observed by the tree, preview tabs, and local Markdown images.
export function refreshWorkspaceFiles(
  rootKey: string,
  relativeDirs: readonly string[] | null = null,
  refreshPreviews = true,
): void {
  invalidateWorkspaceMarkdownImages(rootKey, relativeDirs);
  workspaceFileSyncStore.setState((state) => ({
    refresh: {
      rootKey,
      relativeDirs,
      refreshPreviews,
      nonce: (state.refresh?.nonce ?? 0) + 1,
    },
  }));
}

type WatchTarget = Parameters<typeof watchWorkspaceDirectories>[0];
const CLEAR_WATCHES: WatchTarget = {
  workspaceId: null,
  worktreePath: null,
  relativeDirs: [],
};

class DirectoryWatchBinding {
  private readonly watchMutex = new Mutex();
  private owner = 0;
  private resetEpoch = 0;
  private pending: WatchTarget | null = null;
  private lastKey: string | null = null;

  // Acquires the active root's watch ownership and ignores stale updates from its predecessor.
  bind(): { update: (target: WatchTarget) => void; release: () => void } {
    const owner = ++this.owner;
    return {
      update: (target) => {
        if (owner === this.owner) this.publish(target);
      },
      release: () => {
        if (owner === this.owner) {
          this.owner += 1;
          this.publish(CLEAR_WATCHES);
        }
      },
    };
  }

  // Invalidates active watch ownership and clears coalesced/deduplicated watch state.
  reset(): void {
    this.owner += 1;
    this.resetEpoch += 1;
    this.pending = null;
    this.lastKey = null;
  }

  // Coalesces pending watch targets into one latest registration.
  private publish(target: WatchTarget): void {
    this.pending = target;
    void this.flush();
  }

  // Applies native registrations serially via `es-toolkit` `Mutex` and surfaces setup failures.
  private async flush(): Promise<void> {
    if (this.watchMutex.isLocked) return;
    await this.watchMutex.acquire();
    try {
      while (this.pending) {
        const target = this.pending;
        this.pending = null;
        const key = JSON.stringify(target);
        if (key === this.lastKey) continue;
        const epoch = this.resetEpoch;
        try {
          await watchWorkspaceDirectories(target);
          if (epoch === this.resetEpoch) this.lastKey = key;
        } catch (error) {
          if (epoch !== this.resetEpoch) continue;
          this.lastKey = null;
          const message = extractErrorMessage(error);
          if (message) appToast.error(message);
        }
      }
    } finally {
      this.watchMutex.release();
      if (this.pending) {
        void this.flush();
      }
    }
  }
}

const nativeWatches = new DirectoryWatchBinding();

/** Owns one active root's native watch registration and external refresh subscriptions. */
class WorkspaceFileSyncBinding implements WorkspaceExternalChangeSubscription {
  private readonly binding = nativeWatches.bind();
  private readonly unlisteners: Array<() => void> = [];
  private signals: WorkspaceExternalChangeSubscription | null = null;
  private started = false;
  private disposed = false;

  constructor(
    private readonly executionRoot: ExecutionRootTarget | null,
    private readonly previewStore: StoreApi<WorkspaceFilePreviewStoreState>,
    private readonly sources?: WorkspaceExternalSignalSources<WorkspaceDirectoriesChangedEvent>,
  ) {}

  // Starts subscriptions once while retaining watches for tabs whose tree is unmounted.
  start = async (): Promise<void> => {
    if (this.started || this.disposed) return;
    this.started = true;
    const root = this.executionRoot;
    if (!root) {
      void this.previewStore.getState().setActiveRoot(null);
      this.binding.update(CLEAR_WATCHES);
      return;
    }
    this.unlisteners.push(
      this.previewStore.subscribe(() => this.updateWatches()),
      workspaceFileSyncStore.subscribe((state, previous) => {
        if (state.tree !== previous.tree) this.updateWatches();
        this.refreshPreviews(state, previous);
      }),
    );
    this.signals = createWorkspaceExternalChangeSubscription({
      sources: {
        subscribeWatcher: onWorkspaceDirectoriesChanged,
        ...this.sources,
      },
      onSignal: (event) => {
        if (event.kind === "watcher") {
          if (matchesExecutionRootEvent(root, event.payload))
            refreshWorkspaceFiles(root.rootKey, event.payload.relativeDirs);
        } else refreshWorkspaceFiles(root.rootKey);
      },
    });
    this.updateWatches();
    // Refresh retained non-evicted tabs first so setActiveRoot coalesces onto the same read token for any active tab.
    void this.previewStore.getState().refreshExecutionRoot(root.rootKey);
    void this.previewStore.getState().setActiveRoot(root.rootKey);
    try {
      await this.signals.start();
    } catch (error) {
      this.dispose();
      throw error;
    }
  };

  // Releases every subscription and invalidates this binding's native watch ownership.
  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    for (const unlisten of this.unlisteners) unlisten();
    this.unlisteners.length = 0;
    this.signals?.dispose();
    this.binding.release();
  };

  // Publishes the bounded union of expanded folders and retained tab parent directories.
  private updateWatches(): void {
    const target = this.executionRoot;
    if (!target) return;
    const root = this.previewStore.getState().byRoot[target.rootKey];
    const tree = workspaceFileSyncStore.getState().tree;
    const mounted = tree?.rootKey === target.rootKey;
    const paths = root?.tabs.map((tab) => tab.relativePath) ?? [];
    this.binding.update(
      mounted || paths.length > 0
        ? {
            workspaceId: target.workspaceId,
            worktreePath: target.worktreePath,
            relativeDirs: getWatchedWorkspaceDirs({
              expandedDirs: mounted ? tree.expandedDirs : new Set(),
              openFilePaths: paths,
            }),
          }
        : CLEAR_WATCHES,
    );
  }

  // Refreshes only retained tabs affected by the latest execution-root signal.
  private refreshPreviews(state: FileSyncState, previous: FileSyncState): void {
    const rootKey = this.executionRoot?.rootKey;
    const refresh = state.refresh;
    if (
      !refresh ||
      refresh === previous.refresh ||
      refresh.rootKey !== rootKey ||
      !refresh.refreshPreviews
    )
      return;
    const paths =
      this.previewStore
        .getState()
        .byRoot[refresh.rootKey]?.tabs.map((tab) => tab.relativePath) ?? [];
    const affected = refresh.relativeDirs
      ? computeTabsToRefreshOnWatchEvent(paths, refresh.relativeDirs)
      : paths;
    void this.previewStore
      .getState()
      .refreshExecutionRoot(refresh.rootKey, affected);
  }
}

// Creates the public execution-root synchronization boundary with injectable external signal sources.
export function createWorkspaceFileSync(params: {
  executionRoot: ExecutionRootTarget | null;
  previewStore?: StoreApi<WorkspaceFilePreviewStoreState>;
  sources?: WorkspaceExternalSignalSources<WorkspaceDirectoriesChangedEvent>;
}): WorkspaceExternalChangeSubscription {
  return new WorkspaceFileSyncBinding(
    params.executionRoot,
    params.previewStore ?? useWorkspaceFilePreviewStore,
    params.sources,
  );
}

// Keeps the active root's tab watches alive while the Files pane is hidden.
export function useWorkspaceFileExternalSync(
  executionRoot: ExecutionRootTarget | null,
  previewStore: StoreApi<WorkspaceFilePreviewStoreState> = useWorkspaceFilePreviewStore,
): void {
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? "";
  const executionRootKey = executionRoot?.executionRootKey ?? "";
  const executionPath = executionRoot?.executionPath ?? null;
  const target = useMemo(
    () =>
      workspaceId === null
        ? null
        : {
            workspaceId,
            worktreePath,
            rootKey,
            executionRootKey,
            executionPath,
          },
    [workspaceId, worktreePath, rootKey, executionRootKey, executionPath],
  );
  useEffect(() => {
    const binding = createWorkspaceFileSync({
      executionRoot: target,
      previewStore,
    });
    void binding.start().catch((error) => {
      const message = extractErrorMessage(error);
      if (message) appToast.error(message);
    });
    return binding.dispose;
  }, [target, previewStore]);
}
