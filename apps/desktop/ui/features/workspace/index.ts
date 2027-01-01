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
export { useWorkspacesQuery } from "./useWorkspaces";
export {
  handleWorkspaceTrustKeyDown,
  WorkspaceTrustDialogBody,
} from "./WorkspaceTrustDialog";
export {
  archiveWorkspaceThread,
  deleteWorkspaceThread,
  openWorkspaceWithPicker,
  registerWorkspaceWithTrust,
  removeWorkspaceFromList,
  THREADS_QUERY_KEY,
} from "./workspaceCommands";
export { useWorkspaceTrustStore } from "./workspaceTrustStore";
