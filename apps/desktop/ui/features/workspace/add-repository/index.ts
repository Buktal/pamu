/** Public exports for the Unified Add Repository modal feature. */
export { AddRepositoryDialogBody } from "./AddRepositoryDialog";
export {
  openAddRepositoryDialog,
  useAddRepositoryStore,
} from "./addRepositoryStore";
export {
  cloneFailureTranslationKey,
  deriveFolderNameFromUrl,
  isValidCloneUrl,
  isValidFolderName,
  joinCloneTargetPath,
  parseCloneProgressPercent,
} from "./cloneUrlUtils";
export type {
  ActiveCloneState,
  AddRepositoryDialogController,
} from "./useAddRepositoryDialog";
