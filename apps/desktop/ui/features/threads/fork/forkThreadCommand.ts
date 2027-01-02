/**
 * React-free command coordinator for native thread forking.
 * Invokes `forkThread` over the agent transport, updates TanStack Query caches for threads,
 * and workspaces, activates the newly created child thread, and surfaces errors.
 */

import type { ForkThreadResult, ForkThreadTarget } from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { forkThread } from "@/agent/client";
import { activateChildThread } from "@/features/threads/childThreadActivation";
import { appQueryClient } from "@/lib/queryClient";
import { appToast } from "@/state";

export interface ForkThreadOptions {
  carryUncommittedChanges?: boolean;
}

export interface ExecuteForkThreadParams {
  sourceThreadId: string;
  upToTurnId?: string | null;
  target: ForkThreadTarget;
  carryUncommittedChanges?: boolean;
  title?: string | null;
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
      carryUncommittedChanges: params.carryUncommittedChanges ?? false,
      worktreeStartHead: null,
      worktreeBranchName: null,
      title: params.title ?? null,
    });

    activateChildThread(result, queryClient);

    return result;
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.forkThreadFailed");
    return null;
  }
}
