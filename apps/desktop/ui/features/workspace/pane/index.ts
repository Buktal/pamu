/** Public facade for workspace Files, Changes, bounded read-only previews, and filesystem synchronization. */
export {
  GitChangeList,
  type GitChangeListProps,
  GitDiffViewerPane,
  type GitDiffViewerPaneProps,
  WorkspaceChangesPane,
  type WorkspaceChangesPaneProps,
} from "@/features/workspace/changes";
export {
  createWorkspaceFilePreviewStore,
  getExecutionRootFilePreviewSlice,
  refreshWorkspaceFiles,
  useWorkspaceFileExternalSync,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewRoot,
  type WorkspaceFilePreviewSlice,
  type WorkspaceFilePreviewStoreState,
  type WorkspaceFilePreviewTab,
} from "@/features/workspace/file-preview";
export {
  createWorkspaceFileTreeController,
  type GitFileStatusKind,
  type WorkspaceFileTreeController,
  type WorkspaceFileTreeControllerState,
  type WorkspaceFileTreeTransport,
} from "@/features/workspace/file-tree";
export {
  type CheckpointWorkbenchSyncDeps,
  collectAffectedParentDirs,
  resolvePreviewRootKeyForExecutionRoot,
  type SyncWorkbenchAfterCheckpointParams,
  syncWorkbenchAfterCheckpointMutation,
} from "./checkpointWorkbenchSync";
export {
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
} from "./WorkspaceFilesPane";
export {
  WorkspaceSidePane,
  type WorkspaceSidePaneProps,
  WorkspaceSidePaneView,
  type WorkspaceSidePaneViewProps,
} from "./WorkspaceSidePane";
