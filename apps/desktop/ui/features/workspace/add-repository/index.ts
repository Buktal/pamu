/** Public exports for the Unified Add Repository modal feature. */
export {
  AddRepositoryDialog,
  AddRepositoryDialogBody,
  type AddRepositoryDialogBodyProps,
  type AddRepositoryDialogProps,
} from "./AddRepositoryDialog";
export {
  type AddRepositoryTab,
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
export { addRepositoryLocale } from "./i18n";
export {
  type ActiveCloneState,
  type AddRepositoryDialogController,
  GITHUB_REPOS_QUERY_KEY,
  useAddRepositoryDialog,
} from "./useAddRepositoryDialog";
