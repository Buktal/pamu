/**
 * Public facade for the single-source thread action menu shared by TitleBar and sidebar rows.
 */

export { InlineThreadRenameInput } from "./InlineThreadRenameInput";
export {
  ThreadActionContextMenuContent,
  ThreadActionDropdownMenu,
  type ThreadActionGitBranchMenuConfig,
  ThreadActionMenuItems,
  type ThreadActionMenuProps,
  type ThreadMenuPrimitives,
} from "./ThreadActionMenu";
export {
  archiveThreadsWithUndoToast,
  archiveThreadWithUndoToast,
  buildSharedThreadMenuCallbacks,
  isThreadArchiveBlocked,
  resolveActiveLogFilePath,
  resolveRevealInFileManagerKey,
  resolveThreadExecutionPath,
} from "./threadMenuActions";
export {
  type UseInlineThreadRenameOptions,
  type UseInlineThreadRenameResult,
  useInlineThreadRename,
} from "./useInlineThreadRename";
