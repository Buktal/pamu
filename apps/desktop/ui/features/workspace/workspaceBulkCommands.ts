/**
 * Batch RPC workspace thread commands for sidebar tag updates, bulk archive with Undo,
 * and bulk active/archived thread deletion.
 */

import type {
  BatchArchiveThreadsResult,
  BatchDeleteThreadsResult,
  BatchUpdateThreadTagsResult,
  Thread,
} from "@pamu/contracts";
import {
  archiveThreadsBatch,
  batchUpdateThreadTags,
  deleteThreadsBatch,
} from "@/agent/client";
import i18n from "@/i18n";
import {
  appToast,
  THREADS_QUERY_KEY,
  useDiffCommentStore,
  useNavigationStore,
} from "@/state";
import {
  invalidateWorkspaceThreadQueries,
  purgeThreadRendererState,
  resolveQueryClient,
  restoreWorkspaceThread,
  runWorkspaceCommand,
  threadCommandScope,
  type WorkspaceCommandOptions,
  type WorkspaceCommandScope,
} from "./workspaceCommands";

// Adds and/or removes custom tags across one or more threads and refreshes the thread list cache.
export async function updateWorkspaceThreadsTags(
  params: {
    threadIds: string[];
    addTags: string[];
    removeTags: string[];
  },
  deps?: WorkspaceCommandOptions,
): Promise<BatchUpdateThreadTagsResult | null> {
  const queryClient = resolveQueryClient(deps);
  const scope: WorkspaceCommandScope =
    params.threadIds.length === 1 && params.threadIds[0]
      ? threadCommandScope(params.threadIds[0])
      : "thread-batch";
  return runWorkspaceCommand(
    scope,
    "errors.updateThreadTagsFailed",
    async () => {
      const result = await batchUpdateThreadTags(params);
      if (result.updatedThreads.length > 0) {
        const updatedById = new Map(
          result.updatedThreads.map((thread) => [thread.id, thread]),
        );
        queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, (current) =>
          current?.map((thread) => updatedById.get(thread.id) ?? thread),
        );
      }
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      return result;
    },
  );
}

// Archives a batch of idle threads via batch IPC, skips running/pending ones, emits an Undo toast, and updates caches.
export async function bulkArchiveWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchArchiveThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "thread-batch",
    "errors.archiveThreadFailed",
    async () => {
      const result = await archiveThreadsBatch(threadIds);
      const archivedSet = new Set(result.archivedThreadIds);
      for (const id of result.archivedThreadIds) {
        await purgeThreadRendererState(id);
      }
      const nav = useNavigationStore.getState();
      if (nav.activeThreadId !== null && archivedSet.has(nav.activeThreadId)) {
        nav.startNewThread(nav.activeWorkspaceId);
      }
      await invalidateWorkspaceThreadQueries(queryClient);

      const archivedCount = result.archivedThreadIds.length;
      const skippedCount = result.skippedThreadIds.length;
      if (archivedCount === 0 && skippedCount > 0) {
        appToast.info(i18n.t("sidebar.bulkArchiveAllSkippedToast"));
      } else if (archivedCount > 0) {
        const undoIds = [...result.archivedThreadIds];
        const message =
          skippedCount > 0
            ? i18n.t("sidebar.bulkArchivedWithSkippedToast", {
                archived: archivedCount,
                skipped: skippedCount,
              })
            : i18n.t("sidebar.bulkArchivedToast", { count: archivedCount });
        appToast.success(message, {
          action: {
            label: i18n.t("sidebar.undoArchiveAction"),
            onClick: () => {
              void Promise.all(
                undoIds.map((id) => restoreWorkspaceThread(id, deps)),
              );
            },
          },
        });
      }
      return result;
    },
  );
}

// Permanently deletes a batch of active or archived threads via batch IPC, cleans up renderer caches, and resets active view if deleted.
export async function bulkDeleteWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchDeleteThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "thread-batch",
    "errors.deleteThreadFailed",
    async () => {
      const result = await deleteThreadsBatch(threadIds);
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
