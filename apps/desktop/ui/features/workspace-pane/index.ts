/**
 * Public entry point for the right sibling workspace side-pane shell (Files & Changes tabs),
 * bounded read-only file tabs, external synchronization, and workspace actions.
 */
export {
  GitChangeList,
  type GitChangeListProps,
  GitDiffViewerPane,
  type GitDiffViewerPaneProps,
  WorkspaceChangesPane,
  type WorkspaceChangesPaneProps,
} from "./changes";
export {
  createWorkspaceFileEditorStore,
  type EditorDirtyScope,
  type FailedEditorSaveTarget,
  type FileTabEditState,
  getExecutionRootFileEditorSlice,
  isTargetInsideCodeEditor,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileTabState,
} from "./file-editor";
export {
  createWorkspaceFilePreviewStore,
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "./file-preview/filePreviewStore";
export { useWorkspaceFileExternalSync } from "./file-preview/workspaceFileSync";
export {
  createWorkspaceFileTreeController,
  type GitFileStatusKind,
  type WorkspaceFileTreeController,
  type WorkspaceFileTreeControllerState,
  type WorkspaceFileTreeTransport,
} from "./file-tree";
export {
  createUnsavedBuffersHostSync,
  createUnsavedGuardStore,
  focusFailedSaveTab,
  notifyFileTreeDirsChanged,
  UnsavedChangesDialog,
  UnsavedChangesDialogBody,
  UnsavedFileList,
  type UnsavedGuardPrompt,
  type UnsavedGuardStoreState,
  useUnsavedBuffersHostSync,
  useUnsavedGuardStore,
} from "./unsaved-guard";
export {
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
} from "./WorkspaceFilesPane";
export {
  WorkspaceSidePane,
  type WorkspaceSidePaneProps,
} from "./WorkspaceSidePane";
