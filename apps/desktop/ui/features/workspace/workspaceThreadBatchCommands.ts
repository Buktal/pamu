/**
 * Transactional thread tagging and bulk lifecycle commands backed by dedicated IPC endpoints.
 * Extracted from workspaceCommands.ts to keep workspace command modules focused and concise.
 */

import type {
  BatchArchiveThreadsResult,
  BatchDeleteThreadsResult,
  BatchUpdateThreadTagsResult,
  Thread,
} from "@pamu/contracts";
import {
  batchArchiveThreads,
  batchUpdateThreadTags,
  deleteThreads,
  restoreThread,
  setThreadTags,
} from "@/agent/client";
import {
  THREADS_QUERY_KEY,
  useDiffCommentStore,
  useNavigationStore,
} from "@/state";
import {
  invalidateWorkspaceThreadQueries,
  purgeThreadRendererState,
  resolveQueryClient,
  runWorkspaceCommand,
  threadCommandScope,
  type WorkspaceCommandOptions,
} from "./workspaceCommands";

// Replaces all custom tags on a thread and refreshes the active thread list.
export async function updateWorkspaceThreadTags(
  threadId: string,
  tags: string[],
  deps?: WorkspaceCommandOptions,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    threadCommandScope(threadId),
    "errors.updateThreadTagsFailed",
    async () => {
      const updated = await setThreadTags({ threadId, tags });
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      return updated;
    },
  );
}

// Applies additive and subtractive tag updates across a batch of threads and refreshes the thread list.
export async function batchUpdateWorkspaceThreadTags(
  threadIds: string[],
  addTags: string[],
  removeTags: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchUpdateThreadTagsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "thread-batch",
    "errors.updateThreadTagsFailed",
    async () => {
      const result = await batchUpdateThreadTags({
        threadIds,
        addTags,
        removeTags,
      });
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      return result;
    },
  );
}

// Archives a batch of idle threads, purges renderer caches for archived IDs, and advances active focus if needed.
export async function batchArchiveWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchArchiveThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "thread-batch",
    "errors.archiveThreadFailed",
    async () => {
      const result = await batchArchiveThreads(threadIds);
      const archivedSet = new Set(result.archivedThreadIds);
      for (const id of result.archivedThreadIds) {
        await purgeThreadRendererState(id);
      }
      const nav = useNavigationStore.getState();
      if (nav.activeThreadId !== null && archivedSet.has(nav.activeThreadId)) {
        nav.startNewThread(nav.activeWorkspaceId);
      }
      await invalidateWorkspaceThreadQueries(queryClient);
      return result;
    },
  );
}

// Restores a batch of archived threads (used by bulk-archive Undo) and refreshes workspace queries.
export async function batchRestoreWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<Thread[] | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "thread-batch",
    "errors.restoreThreadFailed",
    async () => {
      const restored: Thread[] = [];
      for (const id of threadIds) {
        restored.push(await restoreThread(id));
      }
      await invalidateWorkspaceThreadQueries(queryClient);
      return restored;
    },
  );
}

// Permanently deletes a batch of active or archived threads transactionally via IPC, purges caches, and resets active view if deleted.
export async function batchDeleteWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchDeleteThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "thread-batch",
    "errors.deleteThreadFailed",
    async () => {
      const result = await deleteThreads(threadIds);
      const deletedSet = new Set(result.deletedThreadIds);
      for (const id of result.deletedThreadIds) {
        useDiffCommentStore.getState().clearThreadCheckpointComments(id);
        await purgeThreadRendererState(id);
      }
      const nav = useNavigationStore.getState();
      if (nav.activeThreadId !== null && deletedSet.has(nav.activeThreadId)) {
        nav.startNewThread(nav.activeWorkspaceId);
      }
      await invalidateWorkspaceThreadQueries(queryClient);
      return result;
    },
  );
}
