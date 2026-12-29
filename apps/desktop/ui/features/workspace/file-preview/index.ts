/**
 * Narrow facade for multi-tab workspace file preview classification and pane rendering.
 */
export {
  formatFileByteSize,
  TRUNCATED_PREVIEW_PREFIX_BYTES,
} from "./filePreviewModel";
export { useWorkspaceFilePreviewStore } from "./filePreviewStore";

export { useWorkspaceFileExternalSync } from "./workspaceFileSync";
