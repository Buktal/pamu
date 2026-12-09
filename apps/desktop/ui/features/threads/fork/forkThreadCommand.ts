/**
 * React-free command coordinator for native thread forking.
 * Invokes `forkThread` over the agent transport, updates TanStack Query caches for threads,
 * workspaces, and storage quota, activates the newly created child thread, and surfaces errors.
 */

import type {
  ForkThreadRequest,
  ForkThreadResult,
  ForkThreadTarget,
  Thread,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { forkThread } from "@/agent/client";
import { STORAGE_QUOTA_QUERY_KEY } from "@/features/storage";
import { THREADS_QUERY_KEY, WORKSPACES_QUERY_KEY } from "@/features/workspaces";
import { appQueryClient } from "@/lib/queryClient";
import { useNavigationStore, useNoticeStore } from "@/state";

export interface ExecuteForkThreadParams {
  sourceThreadId: string;
  upToTurnId?: string | null;
  target: ForkThreadTarget;
  title?: string | null;
}

export interface ExecuteForkThreadDeps {
  queryClient?: QueryClient;
  forkThreadFn?: (request: ForkThreadRequest) => Promise<ForkThreadResult>;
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
  deps?: ExecuteForkThreadDeps,
): Promise<ForkThreadResult | null> {
  const queryClient = deps?.queryClient ?? appQueryClient;
  const invokeFork = deps?.forkThreadFn ?? forkThread;

  try {
    const result = await invokeFork({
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
        queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY }),
      );
    }
    void Promise.all(invalidations);

    useNavigationStore
      .getState()
      .selectThread(result.thread.id, result.thread.workspaceId);

    return result;
  } catch (error) {
    useNoticeStore
      .getState()
      .setErrorFromUnknown(error, "errors.forkThreadFailed");
    return null;
  }
}
