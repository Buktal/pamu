/**
 * Public facade for the single-source thread action menu shared by TitleBar and sidebar rows.
 */

export {
  ThreadActionContextMenuContent,
  ThreadActionDropdownMenu,
  ThreadActionMenuItems,
  type ThreadActionMenuProps,
  type ThreadMenuPrimitives,
} from "./ThreadActionMenu";
export {
  archiveThreadWithUndoToast,
  buildSharedThreadMenuCallbacks,
  isThreadArchiveBlocked,
  resolveActiveLogFilePath,
  resolveRevealInFileManagerKey,
  resolveThreadExecutionPath,
} from "./threadMenuActions";
