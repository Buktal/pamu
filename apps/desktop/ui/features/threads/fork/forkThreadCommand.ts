/**
 * React-free command coordinator for native thread forking.
 * Invokes `forkThread` over the agent transport, updates TanStack Query caches for threads,
 * and workspaces, activates the newly created child thread, and surfaces errors.
 */

import type {
  ForkThreadResult,
  ForkThreadTarget,
  Thread,
  Workspace,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { forkThread } from "@/agent/client";
import { appQueryClient } from "@/lib/queryClient";
import {
  appToast,
  THREADS_QUERY_KEY,
  useNavigationStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

export interface ExecuteForkThreadParams {
  sourceThreadId: string;
  upToTurnId?: string | null;
  target: ForkThreadTarget;
  title?: string | null;
}

// Inserts or updates a newly forked child thread at the head of the cached flat thread list.
function upsertForkedThreadInCache(
  queryClient: QueryClient,
  childThread: Thread,
): void {
  queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, (current) => {
    const existing = current ?? [];
    const filtered = existing.filter((entry) => entry.id !== childThread.id);
    return [childThread, ...filtered];
  });
}

// Executes a native session fork, syncs TanStack Query state, switches to the child thread, and surfaces failures.
export async function executeForkThread(
  params: ExecuteForkThreadParams,
  queryClient: QueryClient = appQueryClient,
): Promise<ForkThreadResult | null> {
  try {
    const result = await forkThread({
      sourceThreadId: params.sourceThreadId,
      upToTurnId: params.upToTurnId ?? null,
      target: params.target,
      worktreeStartHead: null,
      worktreeBranchName: null,
      title: params.title ?? null,
    });

    upsertForkedThreadInCache(queryClient, result.thread);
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
        threadId: result.thread.id,
        workspaceId,
        workspaceName,
        worktreePath: result.thread.worktreePath,
        bootstrap: result.worktreeBootstrap,
      });
    }

    return result;
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.forkThreadFailed");
    return null;
  }
}
