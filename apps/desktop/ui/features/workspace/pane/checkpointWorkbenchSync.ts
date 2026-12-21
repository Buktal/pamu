/** Refreshes affected read-only previews, Git state, and the mounted tree after checkpoint mutations. */
import type { StoreApi } from "zustand";
import {
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "@/features/workspace/file-preview/filePreviewStore";
import {
  refreshWorkspaceFiles,
  workspaceFileSyncStore,
} from "@/features/workspace/file-preview/workspaceFileSync";
import {
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "@/features/workspace/git/workspaceGitStore";
import {
  getParentRelativeDir,
  normalizeExecutionRootPathKey,
} from "@/lib/executionRoot";
import { useWorkbenchSyncStore } from "@/state";

export interface CheckpointWorkbenchSyncDeps {
  previewStore?: StoreApi<WorkspaceFilePreviewStoreState>;
  gitStore?: StoreApi<WorkspaceGitStoreState>;
  notifyFileTreeDirsFn?: (params: {
    executionRoot: string;
    rootKey: string | null;
    relativeDirs: readonly string[];
  }) => void;
}

export interface SyncWorkbenchAfterCheckpointParams
  extends CheckpointWorkbenchSyncDeps {
  executionRoot: string;
  affectedPaths: readonly string[];
  refreshFileTree?: boolean;
}

// Resolves the exact preview root matching a canonical physical execution directory.
export function resolvePreviewRootKeyForExecutionRoot(
  byRoot: WorkspaceFilePreviewStoreState["byRoot"],
  executionRoot: string,
): string | null {
  const target = normalizeExecutionRootPathKey(executionRoot);
  return (
    Object.entries(byRoot).find(
      ([, root]) => root.target.executionRootKey === target,
    )?.[0] ?? null
  );
}

// Returns sorted unique parent directories of backend-validated relative paths.
export function collectAffectedParentDirs(
  affectedPaths: readonly string[],
): string[] {
  return [...new Set(affectedPaths.map(getParentRelativeDir))].sort(
    (left, right) => left.localeCompare(right),
  );
}

// Compares the active Git binding to the checkpoint's physical execution directory.
function doesGitStoreMatchExecutionRoot(
  state: WorkspaceGitStoreState,
  executionRoot: string,
): boolean {
  if (!state.rootKey) return false;
  const target = normalizeExecutionRootPathKey(executionRoot);
  return [
    state.executionRootKey,
    state.worktreePath,
    state.status?.executionRootKey,
  ].some(
    (candidate) =>
      candidate && normalizeExecutionRootPathKey(candidate) === target,
  );
}

// Refreshes restored previews once, invalidates Git diffs, and emits a tree-only refresh signal.
export async function syncWorkbenchAfterCheckpointMutation(
  params: SyncWorkbenchAfterCheckpointParams,
): Promise<void> {
  const previewStore = params.previewStore ?? useWorkspaceFilePreviewStore;
  const gitStore = params.gitStore ?? workspaceGitStore;
  const rootKey = resolvePreviewRootKeyForExecutionRoot(
    previewStore.getState().byRoot,
    params.executionRoot,
  );
  if (rootKey)
    await previewStore
      .getState()
      .refreshExecutionRoot(rootKey, params.affectedPaths);
  const gitState = gitStore.getState();
  const gitMatches = doesGitStoreMatchExecutionRoot(
    gitState,
    params.executionRoot,
  );
  if (gitMatches)
    await gitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
  if (params.refreshFileTree === false || params.affectedPaths.length === 0)
    return;
  const tree = workspaceFileSyncStore.getState().tree;
  const treeMatches =
    tree?.executionRootKey ===
    normalizeExecutionRootPathKey(params.executionRoot);
  const targetRootKey =
    rootKey ??
    (gitMatches ? gitState.rootKey : treeMatches ? tree.rootKey : null);
  const relativeDirs = collectAffectedParentDirs(params.affectedPaths);
  if (params.notifyFileTreeDirsFn)
    params.notifyFileTreeDirsFn({
      executionRoot: params.executionRoot,
      rootKey: targetRootKey,
      relativeDirs,
    });
  else if (targetRootKey)
    refreshWorkspaceFiles(targetRootKey, relativeDirs, false);
}

useWorkbenchSyncStore.subscribe((state, prev) => {
  const signal = state.lastCheckpointMutation;
  if (signal && signal !== prev.lastCheckpointMutation) {
    void syncWorkbenchAfterCheckpointMutation({
      executionRoot: signal.executionRoot,
      affectedPaths: signal.affectedPaths,
      refreshFileTree: signal.refreshFileTree,
    });
  }
});
