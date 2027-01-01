/**
 * Shared post-creation activation sequence for forked and rewound child threads.
 * Upserts the child thread into the flat threads cache, invalidates affected queries,
 * selects the child thread in navigation state, and dispatches worktree bootstrap when needed.
 */

import type {
  Thread,
  Workspace,
  WorktreeBootstrapSummary,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import {
  THREADS_QUERY_KEY,
  useNavigationStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

export interface ChildThreadActivationResult {
  thread: Thread;
  createdWorktree: boolean;
  worktreeBootstrap: WorktreeBootstrapSummary | null;
}

// Activates a newly created child thread across query caches, navigation, and worktree bootstrap.
export function activateChildThread(
  result: ChildThreadActivationResult,
  queryClient: QueryClient,
): void {
  queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, (current) => {
    const existing = current ?? [];
    const filtered = existing.filter((entry) => entry.id !== result.thread.id);
    return [result.thread, ...filtered];
  });

  const invalidations: Array<Promise<void>> = [
    queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
  ];
  if (result.createdWorktree) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    );
  }
  void Promise.all(invalidations);

  useNavigationStore
    .getState()
    .selectThread(result.thread.id, result.thread.workspaceId);

  if (
    result.thread.workspaceId &&
    result.createdWorktree &&
    result.worktreeBootstrap &&
    result.thread.worktreePath
  ) {
    const workspaceId = result.thread.workspaceId;
    const workspaces =
      queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
    const workspaceName =
      workspaces?.find((ws) => ws.id === workspaceId)?.name ??
      result.thread.workspace.split(/[\\/]/).filter(Boolean).pop() ??
      workspaceId;
    useWorkbenchSyncStore.getState().requestWorktreeBootstrap({
      workspaceId,
      workspaceName,
      worktreePath: result.thread.worktreePath,
      bootstrap: result.worktreeBootstrap,
    });
  }
}
