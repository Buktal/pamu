/**
 * Public entry point for headless workspace and thread queries, lifecycle commands,
 * path normalization helpers, external change subscriptions, and sidebar grouping utilities.
 */
export {
  buildExecutionRootKey,
  createExecutionRootTarget,
  deriveExecutionRootContext,
  type ExecutionRootContext,
  type ExecutionRootScopedEvent,
  type ExecutionRootTarget,
  matchesExecutionRootEvent,
  normalizeExecutionRootPathKey,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
export {
  FolderTrustDialog,
  FolderTrustDialogBody,
  type FolderTrustDialogBodyProps,
  handleFolderTrustKeyDown,
} from "./FolderTrustDialog";
export {
  type PendingFolderTrustRequest,
  requestFolderTrustConfirmation,
  useFolderTrustStore,
} from "./folderTrustStore";
export {
  useActiveThread,
  useActiveWorkspace,
  useActiveWorkspaceSync,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspaceCommandBusy,
  useWorkspacesQuery,
} from "./useWorkspaces";
export {
  ARCHIVED_THREADS_QUERY_KEY,
  archiveWorkspaceThread,
  type CreateWorkspaceThreadParams,
  createWorkspaceThread,
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  openWorkspaceWithPicker,
  reconcileActiveWorkspaceSelection,
  refreshWorkspaces,
  relocateWorkspaceWithPicker,
  removeEmptyWorkspace,
  renameWorkspaceThread,
  restoreWorkspaceThread,
  selectRelocatedWorkspace,
  THREADS_QUERY_KEY,
  toggleThreadPinned,
  useWorkspaceCommandStore,
  WORKSPACES_QUERY_KEY,
  type WorkspaceCommandDeps,
} from "./workspaceCommands";
export {
  createWorkspaceExternalChangeSubscription,
  subscribeTurnMetadata,
  subscribeWindowFocus,
  type WorkspaceExternalChangeEvent,
  type WorkspaceExternalChangeSubscription,
  type WorkspaceExternalSignalSources,
} from "./workspaceExternalChange";
export {
  extractPathBasename,
  type GitFileStatusKind,
  getAncestorDirs,
  getParentRelativeDir,
  joinWorkspaceAbsolutePath,
  normalizeComparableWorkspacePath,
  normalizeRelativePath,
} from "./workspacePath";
export {
  canRemoveWorkspace,
  collectArchivedWorkspaceIds,
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  formatRelativeTime,
  type GroupedWorkspaceView,
  groupThreadsByWorkspace,
  providerDisplayLabel,
  SHOW_MORE_THREADS_STEP,
  selectNextActiveThreadAfterRemoval,
  sliceVisibleWorkspaceThreads,
  sortWorkspaceThreads,
  truncatePathMiddle,
  validateThreadTitleInput,
  type WorkspaceThreadGroup,
} from "./workspaceUtils";
