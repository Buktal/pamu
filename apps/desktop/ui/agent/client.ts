/**
 * Agent Runtime command entry destructured from the single desktop backend entry.
 * Pure pass-through commands are bound directly from `desktopTransport` without duplicating
 * parameter or return types; only commands with business-meaningful argument defaults define thin wrappers.
 */
import type {
  ArchivedThreadsQuery,
  HistoryPageDirection,
  Thread,
  ThreadHistoryPage,
} from "@pamu/contracts";
import { desktopTransport } from "./desktop";
import { isWorktreeCreationProgressEvent } from "./eventGuards";
import type {
  TerminalAttachmentHandle,
  ThreadSubscriptionHandle,
} from "./transport";

export type { TerminalAttachmentHandle, ThreadSubscriptionHandle };
export { isWorktreeCreationProgressEvent };

export const {
  listProviders,
  probeProvider,
  probeProviderInstance,
  listProviderCatalog,
  listInstanceCatalog,
  listWorkspaces,
  registerWorkspace,
  relocateWorkspace,
  removeWorkspace,
  searchWorkspaceFiles,
  validateWorkspaceReferences,
  listWorkspaceDirectory,
  readWorkspaceFilePreview,
  writeWorkspaceFile,
  watchWorkspaceDirectories,
  onWorkspaceDirectoriesChanged,
  listThreads,
  searchThreads,
  createThread,
  renameThread,
  setThreadPinned,
  setThreadPermissionMode,
  setThreadExecutionSettings,
  archiveThread,
  restoreThread,
  previewBatchThreadDelete,
  deleteArchivedThreads,
  previewThreadDelete,
  deleteThread,
  stageAttachment,
  cancelStagedAttachment,
  getAttachmentPreview,
  sendTurn,
  respondInteraction,
  interruptTurn,
  fetchThreadSnapshot,
  getThreadHistoryAroundTurn,
  getTurnItemDetail,
  subscribeThread,
  getStorageQuota,
  subscribeStorageQuota,
  exportThread,
  getGitStatus,
  getGitDiff,
  stageGitFiles,
  unstageGitFiles,
  commitGitChanges,
  listGitBranches,
  switchGitBranch,
  createGitBranch,
  watchWorkspaceGit,
  onGitChanged,
  previewGitPush,
  pushGitBranch,
  cancelGitPush,
  getBranchPullRequestStatus,
  preparePullRequest,
  createPullRequest,
  listThreadPullRequests,
  listPullRequestLinkedThreads,
  listManagedWorktrees,
  listWorktreeStartRefs,
  createManagedWorktree,
  cancelWorktreeCreation,
  listWorktreeCreations,
  removeManagedWorktree,
  pruneManagedWorktrees,
  rebuildThreadWorktree,
  onWorktreeCreationProgress,
  getCheckpointDiff,
  previewCheckpointRestore,
  restoreCheckpoint,
  rollbackInterruptedRestore,
  dismissInterruptedRestore,
  createTerminal,
  listTerminals,
  attachTerminal,
  writeTerminal,
  resizeTerminal,
  stopTerminal,
  restartTerminal,
  clearTerminal,
  closeTerminal,
  compactThread,
  cancelThreadCompaction,
  forkThread,
  listNativeSessions,
  importNativeSessions,
  listThreadSubagents,
  getThreadSubagentDetail,
  cancelThreadSubagent,
  listThreadSessionBindings,
  listThreadContextHandoffs,
  getThreadContextHandoff,
  previewProviderSwitch,
  commitProviderSwitch,
} = desktopTransport;

// Lists archived threads with normalized optional workspace, keyword, and sort defaults.
export function listArchivedThreads(
  query?: Partial<ArchivedThreadsQuery>,
): Promise<Thread[]> {
  return desktopTransport.listArchivedThreads({
    workspaceId: query?.workspaceId ?? null,
    query: query?.query ?? null,
    sort: query?.sort ?? "updatedAt",
  });
}

// Fetches one bounded historical page strictly older (default) or newer than cursor for a thread.
export function getThreadHistoryPage(params: {
  threadId: string;
  cursor: string;
  direction?: HistoryPageDirection;
}): Promise<ThreadHistoryPage> {
  return desktopTransport.getThreadHistoryPage({
    threadId: params.threadId,
    cursor: params.cursor,
    direction: params.direction ?? "older",
  });
}
