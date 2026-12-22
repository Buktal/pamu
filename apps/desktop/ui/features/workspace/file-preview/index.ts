/**
 * Narrow facade for multi-tab workspace file preview classification and pane rendering.
 */
export { formatFileByteSize } from "./filePreviewModel";
export {
  createWorkspaceFilePreviewStore,
  useWorkspaceFilePreviewStore,
} from "./filePreviewStore";

export { useWorkspaceFileExternalSync } from "./workspaceFileSync";
