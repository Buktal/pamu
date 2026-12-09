/**
 * Thin React binding connecting `createWorkspaceFileTreeController` to the mounted file tree UI
 * and the shell-level external directory sync bridge scoped by active `ExecutionRoot`.
 */
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { useEffect, useMemo, useRef } from "react";
import { type StoreApi, type UseBoundStore, useStore } from "zustand";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "../file-editor/fileEditorStore";
import {
  notifyFileTreeExpandedDirsChanged,
  registerActiveFileTreeSyncBridge,
} from "../unsaved-guard/fileExternalSync";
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
  refreshAll: () => Promise<void>;
  revealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
}

// Binds the headless execution-root file-tree controller to React lifecycle and external sync bridges.
export function useWorkspaceFileTree(params: {
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey"
  > | null;
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  onSelectFile?: (relativePath: string) => void;
  onFilesRefreshed?: () => void;
}): UseWorkspaceFileTreeResult {
  const {
    executionRoot,
    editorStore = useWorkspaceFileEditorStore,
    onSelectFile,
    onFilesRefreshed,
  } = params;
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? null;

  const callbacksRef = useRef<WorkspaceFileTreeControllerCallbacks>({});
  callbacksRef.current = {
    onSelectFile,
    onFilesRefreshed,
    onRecheckExecutionRootTabs: (targetRootKey) =>
      editorStore.getState().recheckExecutionRootTabsFromDisk(targetRootKey),
    onExpandedDirsChanged: (targetRootKey) => {
      notifyFileTreeExpandedDirsChanged(targetRootKey);
    },
  };

  const controllerRef = useRef<WorkspaceFileTreeController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createWorkspaceFileTreeController({
      initialExecutionRoot: executionRoot,
      getCallbacks: () => callbacksRef.current,
    });
  }
  const controller = controllerRef.current;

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
    return registerActiveFileTreeSyncBridge(rootKey, {
      getExpandedDirs: () => controller.getState().tree.expandedDirs,
      onWatchDirsChanged: (changedDirs) => {
        void controller.getState().handleWatchDirsChanged(changedDirs);
      },
      onFullExternalSignal: () => {
        void controller.getState().handleFullExternalSignal();
      },
    });
  }, [controller, rootKey]);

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
    refreshAll: actions.refreshAll,
    revealMatch: actions.revealMatch,
  };
}
