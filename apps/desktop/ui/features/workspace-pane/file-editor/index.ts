/**
 * Narrow facade for the workspace file editor state store, model constants, editor banners, and focus helpers.
 * Intentionally omits `CodeMirrorEditor` and `codeMirrorTheme` so `@codemirror/*` stays in a Vite lazy chunk.
 */
export { isTargetInsideCodeEditor } from "./codeMirrorUtils";
export {
  type EditorDirtyScope,
  type FailedEditorSaveTarget,
  type FileTabEditState,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
export {
  createWorkspaceFileEditorStore,
  getExecutionRootFileEditorSlice,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
} from "./fileEditorStore";
export {
  WorkspaceFileLimitNoticeBanner,
  WorkspaceFileSaveErrorBanner,
} from "./WorkspaceFileEditorBanners";
