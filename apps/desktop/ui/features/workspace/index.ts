/**
 * Public entry point for headless workspace and thread queries, lifecycle commands,
 * path normalization helpers, external change subscriptions, and sidebar grouping utilities.
 */
export {
  buildExecutionRootKey,
  createExecutionRootTarget,
  deriveExecutionRootContext,
  matchesExecutionRootEvent,
  normalizeExecutionRootPathKey,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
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
  handleWorkspaceTrustKeyDown,
  WorkspaceTrustDialog,
  WorkspaceTrustDialogBody,
} from "./WorkspaceTrustDialog";
export {
  ARCHIVED_THREADS_QUERY_KEY,
  archiveWorkspaceThread,
  createWorkspaceThread,
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  openWorkspaceWithPicker,
  refreshWorkspaces,
  relocateWorkspaceWithPicker,
  removeEmptyWorkspace,
  renameWorkspaceThread,
  resolveWorktreeRemovalFailureMessage,
  restoreWorkspaceThread,
  THREADS_QUERY_KEY,
  toggleThreadPinned,
  WORKSPACES_QUERY_KEY,
} from "./workspaceCommands";
export { useWorkspaceTrustStore } from "./workspaceTrustStore";

export {
  canRemoveWorkspace,
  collectArchivedWorkspaceIds,
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  groupThreadsByWorkspace,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
  truncatePathMiddle,
  validateThreadTitleInput,
} from "./workspaceUtils";
