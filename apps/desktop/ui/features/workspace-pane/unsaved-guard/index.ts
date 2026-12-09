/**
 * Narrow facade for external file synchronization and unsaved-buffer guards.
 * Conflict diff UI components stay internal to `workspace-pane` so headless consumers do not pull in Vite worker modules.
 */
export {
  notifyFileTreeDirsChanged,
  useWorkspaceFileExternalSync,
} from "./fileExternalSync";
export {
  UnsavedChangesDialog,
  UnsavedChangesDialogBody,
} from "./UnsavedChangesDialog";
export { UnsavedFileList } from "./UnsavedFileList";
export {
  createUnsavedBuffersHostSync,
  useUnsavedBuffersHostSync,
} from "./unsavedBuffersSync";
export {
  createUnsavedGuardStore,
  focusFailedSaveTab,
  type UnsavedGuardPrompt,
  type UnsavedGuardStoreState,
  useUnsavedGuardStore,
} from "./unsavedGuardStore";
