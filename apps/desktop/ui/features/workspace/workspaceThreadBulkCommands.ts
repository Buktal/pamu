/**
 * React-free bulk thread commands for batch archiving, tagging, restoring, and permanent deletion.
 * Shares busy-scope tracking, cache purging, and query invalidation helpers with `workspaceCommands.ts`.
 */

import type {
  BatchArchiveThreadsResult,
  BatchDeleteThreadsResult,
  Thread,
  UpdateThreadsTagsInput,
} from "@pamu/contracts";
import {
  archiveThreads,
  deleteThreads,
  restoreThread,
  updateThreadsTags,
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
  type WorkspaceCommandOptions,
} from "./workspaceCommands";

// Archives a batch of idle threads, purges their renderer caches, and resets active selection if archived.
export async function archiveWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchArchiveThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "threads-batch",
    "errors.archiveThreadFailed",
    async () => {
      const result = await archiveThreads(threadIds);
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

// Adds and/or removes custom tags across one or more threads and refreshes the thread list cache.
export async function updateThreadsTagsInList(
  input: UpdateThreadsTagsInput,
  deps?: WorkspaceCommandOptions,
): Promise<Thread[] | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "threads-batch",
    "errors.renameThreadFailed",
    async () => {
      const updated = await updateThreadsTags(input);
      const updatedById = new Map(updated.map((thread) => [thread.id, thread]));
      queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, (current) =>
        current?.map((thread) => updatedById.get(thread.id) ?? thread),
      );
      await invalidateWorkspaceThreadQueries(queryClient);
      return updated;
    },
  );
}

// Restores a batch of archived threads (e.g., from an Undo bulk-archive toast) and refreshes queries.
export async function restoreWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<Thread[] | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "threads-batch",
    "errors.restoreThreadFailed",
    async () => {
      const restored: Thread[] = [];
      for (const threadId of threadIds) {
        restored.push(await restoreThread(threadId));
      }
      await invalidateWorkspaceThreadQueries(queryClient);
      return restored;
    },
  );
}

// Permanently deletes a batch of active or archived threads, cleans up renderer caches, and resets active view if deleted.
export async function deleteWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchDeleteThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "threads-batch",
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
