/**
 * Narrow facade for multi-tab workspace file preview classification and pane rendering.
 */
export {
  type ClassifiedFilePreview,
  classifyWorkspaceFilePreview,
  formatFileByteSize,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
export {
  createWorkspaceFilePreviewStore,
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewRoot,
  type WorkspaceFilePreviewSlice,
  type WorkspaceFilePreviewStoreState,
  type WorkspaceFilePreviewTab,
} from "./filePreviewStore";
export {
  WorkspaceFilePreviewPane,
  type WorkspaceFilePreviewPaneProps,
} from "./WorkspaceFilePreviewPane";
export {
  refreshWorkspaceFiles,
  useWorkspaceFileExternalSync,
} from "./workspaceFileSync";
