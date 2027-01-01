/**
 * Thin React binding connecting `createWorkspaceFileTreeController` to the mounted file tree UI
 * and the shell-level external directory sync bridge scoped by active `ExecutionRoot`.
 */
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { useEffect, useMemo, useRef } from "react";
import { type StoreApi, type UseBoundStore, useStore } from "zustand";
import {
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "@/features/workspace/file-preview/filePreviewStore";
import {
  bindWorkspaceFileTree,
  setWorkspaceFileTreeExpandedDirs,
  workspaceFileSyncStore,
} from "@/features/workspace/file-preview/workspaceFileSync";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import {
  buildTreeNodes,
  type WorkspaceFileTreeNode,
  type WorkspaceFileTreeState,
} from "./fileTreeModel";
import {
  createWorkspaceFileTreeController,
  type RevealTarget,
  type WorkspaceFileTreeController,
  type WorkspaceFileTreeControllerCallbacks,
} from "./workspaceFileTreeController";

export interface UseWorkspaceFileTreeResult {
  state: WorkspaceFileTreeState;
  nodes: WorkspaceFileTreeNode[];
  rootLoading: boolean;
  rootError: string | null;
  rootTruncated: boolean;
  isRefreshing: boolean;
  revealTarget: RevealTarget | null;
  setExpandedDirs: (next: Set<string>) => void;
  toggleDirectory: (relativeDir: string) => void;
  selectPath: (relativePath: string) => void;
  refreshDirectories: (
    dirs: readonly string[],
    silent: boolean,
  ) => Promise<void>;
  refreshAll: () => Promise<void>;
  revealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
}

// Binds the headless execution-root file-tree controller to React lifecycle and external sync bridges.
export function useWorkspaceFileTree(params: {
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
  > | null;
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  onSelectFile?: (relativePath: string) => void;
  onFilesRefreshed?: () => void;
}): UseWorkspaceFileTreeResult {
  const {
    executionRoot,
    previewStore = useWorkspaceFilePreviewStore,
    onSelectFile,
    onFilesRefreshed,
  } = params;
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? null;
  const executionRootKey = executionRoot?.executionRootKey ?? "";

  const callbacksRef = useRef<WorkspaceFileTreeControllerCallbacks>({});
  const controllerRef = useRef<WorkspaceFileTreeController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createWorkspaceFileTreeController({
      initialExecutionRoot: executionRoot,
      getCallbacks: () => callbacksRef.current,
    });
  }
  const controller = controllerRef.current;
  callbacksRef.current = {
    onSelectFile,
    onFilesRefreshed,
    onRefreshPreviews: (targetRootKey) =>
      previewStore.getState().refreshExecutionRoot(targetRootKey),
    onExpandedDirsChanged: (targetRootKey) => {
      setWorkspaceFileTreeExpandedDirs(
        targetRootKey,
        controller.getState().tree.expandedDirs,
      );
    },
  };

  const state = useStore(controller, (snapshot) => snapshot.tree);
  const isRefreshing = useStore(
    controller,
    (snapshot) => snapshot.isRefreshing,
  );
  const revealTarget = useStore(
    controller,
    (snapshot) => snapshot.revealTarget,
  );

  // Binds the controller to the active execution root and cancels stale loads when switching worktrees or workspaces.
  useEffect(() => {
    const target =
      workspaceId && rootKey ? { workspaceId, worktreePath, rootKey } : null;
    void controller.getState().bindExecutionRoot(target);
  }, [controller, rootKey, workspaceId, worktreePath]);

  useEffect(
    () => () => {
      controller.getState().dispose();
    },
    [controller],
  );

  // Bridges mounted tree state into the shell-level external sync controller without clearing open-tab watches on unmount.
  useEffect(() => {
    if (!rootKey) return;
    const unbind = bindWorkspaceFileTree(
      rootKey,
      executionRootKey,
      controller.getState().tree.expandedDirs,
    );
    const unsubscribe = workspaceFileSyncStore.subscribe((state, previous) => {
      if (
        state.refresh === previous.refresh ||
        state.refresh?.rootKey !== rootKey
      )
        return;
      if (state.refresh.relativeDirs)
        void controller
          .getState()
          .handleWatchDirsChanged(state.refresh.relativeDirs);
      else void controller.getState().handleFullExternalSignal();
    });
    return () => {
      unsubscribe();
      unbind();
    };
  }, [controller, rootKey, executionRootKey]);

  const nodes = useMemo(() => buildTreeNodes(state), [state]);
  const actions = controller.getState();

  return {
    state,
    nodes,
    rootLoading: state.loadingDirs.has("") && !state.loadedDirs.has(""),
    rootError: state.errorByDir[""] ?? null,
    rootTruncated: Boolean(state.truncatedByDir[""]),
    isRefreshing,
    revealTarget,
    setExpandedDirs: actions.setExpandedDirs,
    toggleDirectory: actions.toggleDirectory,
    selectPath: actions.selectPath,
    refreshDirectories: actions.refreshDirectories,
    refreshAll: actions.refreshAll,
    revealMatch: actions.revealMatch,
  };
}
