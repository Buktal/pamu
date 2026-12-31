/**
 * Narrow facade for multi-tab workspace file preview classification and pane rendering.
 */
export {
  formatFileByteSize,
  TRUNCATED_PREVIEW_PREFIX_BYTES,
} from "./filePreviewModel";
export {
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "./filePreviewStore";
export {
  openFileLayoutTabIfAllowed,
  openWorkspaceFileTabInSidePane,
} from "./openFileTabInSidePane";

export { useWorkspaceFileExternalSync } from "./workspaceFileSync";
