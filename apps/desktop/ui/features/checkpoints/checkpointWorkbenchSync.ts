/**
 * Real-time workbench synchronization helpers invoked immediately after checkpoint restores or
 * interrupted-restore rollbacks. Collects dirty paths per execution root, reloads affected clean
 * editor tabs silently (or marks deleted tabs missing), preserves unchecked dirty tabs untouched,
 * resets explicitly overwritten `unsaved_in_editor` tabs + resyncs host unsaved summaries,
 * invalidates/refreshes `workspaceGitStore`, and notifies the mounted file tree for affected dirs.
 */
import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import type { StoreApi } from "zustand";
import { syncUnsavedBuffers } from "@/agent/shell";
import {
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "@/features/git/workspaceGitStore";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
} from "@/features/workspace-pane/file-editor";
import { notifyFileTreeDirsChanged } from "@/features/workspace-pane/unsaved-guard";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";

export interface CheckpointWorkbenchSyncDeps {
  editorStore?: StoreApi<WorkspaceFileEditorStoreState>;
  gitStore?: StoreApi<WorkspaceGitStoreState>;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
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
  overwrittenUnsavedPaths?: readonly string[];
  refreshFileTree?: boolean;
}

// Normalizes a workspace-relative path to clean POSIX form for cross-store matching.
function normalizeRelPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

// Extracts the POSIX parent directory (`""` for root-level files) of a workspace-relative path.
function parentRelativeDir(relativePath: string): string {
  const normalized = normalizeRelPath(relativePath);
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? "" : normalized.slice(0, slash);
}

// Resolves the `fileEditorStore` bucket key matching a physical `executionRoot` path, or null.
export function resolveEditorRootKeyForExecutionRoot(
  byRoot: Record<string, WorkspaceFileEditorSlice>,
  executionRoot: string,
): string | null {
  const targetKey = normalizeExecutionRootPathKey(executionRoot);
  if (!targetKey) return null;
  for (const [rootKey, slice] of Object.entries(byRoot)) {
    const candidates = [
      slice.executionRootKey,
      slice.executionPath,
      slice.worktreePath,
      slice.workspacePath,
    ];
    for (const candidate of candidates) {
      if (candidate && normalizeExecutionRootPathKey(candidate) === targetKey) {
        return slice.rootKey || rootKey;
      }
    }
  }
  return null;
}

// Collects all dirty relative paths currently held in `fileEditorStore` for `executionRoot`.
export function collectDirtyPathsForExecutionRoot(
  executionRoot: string,
  editorStore: StoreApi<WorkspaceFileEditorStoreState> = useWorkspaceFileEditorStore,
): string[] {
  const state = editorStore.getState();
  const rootKey = resolveEditorRootKeyForExecutionRoot(
    state.byRoot,
    executionRoot,
  );
  if (!rootKey) return [];
  return state.getDirtyPathsForRoot(rootKey);
}

// Computes sorted unique parent directories for all affected relative paths so the file tree refreshes minimally.
export function collectAffectedParentDirs(
  affectedPaths: readonly string[],
): string[] {
  const dirs = new Set<string>();
  for (const rawPath of affectedPaths) {
    const normalized = normalizeRelPath(rawPath);
    if (!normalized) continue;
    dirs.add(parentRelativeDir(normalized));
  }
  return [...dirs].sort((left, right) => left.localeCompare(right));
}

// Checks whether the active `workspaceGitStore` binding points to `executionRoot`.
function doesGitStoreMatchExecutionRoot(
  gitState: WorkspaceGitStoreState,
  executionRoot: string,
): boolean {
  if (!gitState.rootKey) return false;
  const targetKey = normalizeExecutionRootPathKey(executionRoot);
  if (!targetKey) return false;
  const candidates = [
    gitState.executionRootKey,
    gitState.worktreePath,
    gitState.status?.executionRootKey,
    gitState.status?.summary.repoRoot,
  ];
  return candidates.some(
    (candidate) =>
      candidate && normalizeExecutionRootPathKey(candidate) === targetKey,
  );
}

// Immediately synchronizes open editor tabs, host unsaved summaries, Git status/diff cache, and file tree nodes.
export async function syncWorkbenchAfterCheckpointMutation(
  params: SyncWorkbenchAfterCheckpointParams,
): Promise<void> {
  const editorStore = params.editorStore ?? useWorkspaceFileEditorStore;
  const gitStore = params.gitStore ?? workspaceGitStore;
  const syncUnsavedFn = params.syncUnsavedFn ?? syncUnsavedBuffers;
  const notifyFileTreeDirsFn =
    params.notifyFileTreeDirsFn ?? notifyFileTreeDirsChanged;

  const affectedSet = new Set(
    params.affectedPaths.map(normalizeRelPath).filter(Boolean),
  );
  const overwrittenSet = new Set(
    (params.overwrittenUnsavedPaths ?? [])
      .map(normalizeRelPath)
      .filter(Boolean),
  );
  for (const path of overwrittenSet) {
    affectedSet.add(path);
  }

  const editorState = editorStore.getState();
  const editorRootKey = resolveEditorRootKeyForExecutionRoot(
    editorState.byRoot,
    params.executionRoot,
  );

  let reloadedOverwrittenTab = false;
  const editorReloads: Array<Promise<void>> = [];
  if (editorRootKey && affectedSet.size > 0) {
    const slice = editorState.byRoot[editorRootKey];
    for (const tab of slice?.tabs ?? []) {
      if (!affectedSet.has(tab.relativePath)) continue;
      if (overwrittenSet.has(tab.relativePath)) {
        reloadedOverwrittenTab = true;
        editorReloads.push(
          editorStore
            .getState()
            .refreshTabFromDisk(editorRootKey, tab.relativePath, {
              silent: true,
              forceClean: true,
            }),
        );
      } else if (!tab.dirty) {
        editorReloads.push(
          editorStore
            .getState()
            .refreshTabFromDisk(editorRootKey, tab.relativePath, {
              silent: true,
            }),
        );
      }
      // Unchecked dirty tabs remain untouched in memory to preserve the user's unsaved edits.
    }
  }

  const gitState = gitStore.getState();
  const gitMatches = doesGitStoreMatchExecutionRoot(
    gitState,
    params.executionRoot,
  );
  const gitRefresh = gitMatches
    ? gitStore
        .getState()
        .refreshStatus({ silent: true, invalidateDiffs: true })
        .then(() => {})
    : Promise.resolve();

  await Promise.all([...editorReloads, gitRefresh]);

  if (reloadedOverwrittenTab) {
    const summaries = editorStore.getState().getUnsavedFileSummaries();
    await syncUnsavedFn(summaries).catch(() => {});
  }

  if (params.refreshFileTree !== false && affectedSet.size > 0) {
    const relativeDirs = collectAffectedParentDirs([...affectedSet]);
    if (relativeDirs.length > 0) {
      const targetRootKey =
        editorRootKey ?? (gitMatches ? gitState.rootKey : null);
      notifyFileTreeDirsFn({
        executionRoot: params.executionRoot,
        rootKey: targetRootKey,
        relativeDirs,
      });
    }
  }
}
