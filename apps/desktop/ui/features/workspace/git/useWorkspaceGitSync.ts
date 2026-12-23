/**
 * Synchronizes `workspaceGitStore` and the single-source `workspaceWriteLeaseStore` with the active
 * `ExecutionRoot`, serialized backend `.git` watcher (`es-toolkit` `Mutex` + monotonic `watchSeq`),
 * and unified external-change signals (window focus, Agent turn metadata).
 * Exposes a headless controller keyed strictly on `ExecutionRoot` for deterministic unit testing plus a thin React hook.
 */

import type { GitChangedEvent } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Mutex } from "es-toolkit";
import { useEffect, useMemo } from "react";
import type { StoreApi } from "zustand/vanilla";
import { onGitChanged, watchWorkspaceGit } from "@/agent/client";
import {
  THREADS_QUERY_KEY,
  WORKSPACES_QUERY_KEY,
} from "@/features/workspace/workspaceCommands";
import {
  createWorkspaceExternalChangeSubscription,
  type WorkspaceExternalSignalSources,
} from "@/features/workspace/workspaceExternalChange";
import {
  type ExecutionRootContext,
  type ExecutionRootTarget,
  type GitFileStatusKind,
  matchesExecutionRootEvent,
} from "@/lib/executionRoot";
import { appToast } from "@/state";
import { projectGitStatusByPath } from "./gitModel";
import {
  useWorkspaceGitStore,
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "./workspaceGitStore";
import { workspaceWriteLeaseStore } from "./writeLeaseStore";

export type GitWatchTarget = {
  workspaceId: string;
  worktreePath: string | null;
} | null;

export interface SerializedGitWatchOptions {
  isCancelled?: () => boolean;
  onError?: (error: unknown) => void;
}

export interface SerializedGitWatcher {
  requestWatch: (
    target: GitWatchTarget,
    options?: SerializedGitWatchOptions,
  ) => Promise<void>;
  whenIdle: () => Promise<void>;
}

export interface WorkspaceGitSyncControllerParams {
  executionRoot: Pick<
    ExecutionRootTarget,
    "workspaceId" | "worktreePath" | "rootKey" | "executionRootKey"
  > | null;
  gitStore?: StoreApi<WorkspaceGitStoreState>;
  watchGit?: (
    workspaceId: string | null,
    worktreePath?: string | null,
  ) => Promise<void>;
  watchCoordinator?: SerializedGitWatcher;
  externalSources?: WorkspaceExternalSignalSources<GitChangedEvent>;
  onWorkspaceMetadataChanged?: () => void;
}

export interface WorkspaceGitSyncController {
  start: () => Promise<void>;
  dispose: () => void;
}

export interface UseWorkspaceGitSyncResult {
  gitStatusByPath: ReadonlyMap<string, GitFileStatusKind>;
}

// Serializes backend `.git` watch transitions with `es-toolkit` `Mutex` and a monotonic `watchSeq` token.
export function createSerializedGitWatcher(
  watchGit: (
    workspaceId: string | null,
    worktreePath?: string | null,
  ) => Promise<void> = (workspaceId, worktreePath) =>
    watchWorkspaceGit(workspaceId, worktreePath),
): SerializedGitWatcher {
  const mutex = new Mutex();
  let watchSeq = 0;

  return {
    requestWatch: async (target, options) => {
      watchSeq += 1;
      const mySeq = watchSeq;
      await mutex.acquire();
      try {
        // Drop superseded watch targets overtaken by a newer root switch or StrictMode remount.
        if (mySeq !== watchSeq) return;
        await watchGit(
          target?.workspaceId ?? null,
          target?.worktreePath ?? null,
        );
      } catch (error) {
        if (
          mySeq === watchSeq &&
          target !== null &&
          !options?.isCancelled?.()
        ) {
          options?.onError?.(error);
        }
      } finally {
        mutex.release();
      }
    },

    whenIdle: async () => {
      await mutex.acquire();
      mutex.release();
    },
  };
}

/** Shared serialized `.git` watcher coordinating mount, fast root switches, StrictMode double-mounts, and unmount teardown. */
const defaultSerializedGitWatcher = createSerializedGitWatcher();

// Creates a lifecycle-managed controller binding one `ExecutionRoot` to Git status, `.git` watching, and external signals.
export function createWorkspaceGitSyncController(
  params: WorkspaceGitSyncControllerParams,
): WorkspaceGitSyncController {
  const {
    executionRoot,
    gitStore = workspaceGitStore,
    watchCoordinator = params.watchGit
      ? createSerializedGitWatcher(params.watchGit)
      : defaultSerializedGitWatcher,
    onWorkspaceMetadataChanged,
  } = params;

  let started = false;
  let disposed = false;
  const externalSignals = executionRoot
    ? createWorkspaceExternalChangeSubscription<GitChangedEvent>({
        sources: {
          subscribeWatcher: onGitChanged,
          ...params.externalSources,
        },
        onSignal: (event) => {
          if (disposed) return;
          if (event.kind === "watcher") {
            if (!matchesExecutionRootEvent(executionRoot, event.payload)) {
              return;
            }
            void gitStore.getState().handleGitChangedEvent(event.payload);
            onWorkspaceMetadataChanged?.();
            return;
          }
          void gitStore
            .getState()
            .refreshStatus({ silent: true, invalidateDiffs: true });
          if (event.kind === "turn-metadata") {
            onWorkspaceMetadataChanged?.();
          }
        },
      })
    : null;

  return {
    // Idempotently binds the execution root to `gitStore`, queues serialized OS `.git` watching, and attaches external signals.
    start: async () => {
      if (disposed || started) return;
      started = true;
      void gitStore.getState().bindExecutionRoot(executionRoot);
      const watchTarget: GitWatchTarget = executionRoot
        ? {
            workspaceId: executionRoot.workspaceId,
            worktreePath: executionRoot.worktreePath,
          }
        : null;
      void watchCoordinator.requestWatch(watchTarget, {
        isCancelled: () => disposed,
        onError: (error) => {
          appToast.errorFromUnknown(error, "errors.gitWatchFailed");
        },
      });
      if (externalSignals) {
        await externalSignals.start();
      }
    },

    // Releases external focus, turn-metadata, and `.git` watcher subscriptions idempotently.
    dispose: () => {
      if (disposed) return;
      disposed = true;
      externalSignals?.dispose();
    },
  };
}

// Binds the active `ExecutionRoot` to `workspaceGitStore`, `workspaceWriteLeaseStore`, and unified external-change signals.
export function useWorkspaceGitSync(
  executionRoot: ExecutionRootContext | null,
): UseWorkspaceGitSyncResult {
  const queryClient = useQueryClient();
  const workspaceId = executionRoot?.workspaceId ?? null;
  const worktreePath = executionRoot?.worktreePath ?? null;
  const rootKey = executionRoot?.rootKey ?? null;
  const executionRootKey = executionRoot?.executionRootKey ?? "";
  const status = useWorkspaceGitStore((state) => state.status);

  // Keeps write-lease execution-root metadata synced without resetting `workspaceGitStore` on unrelated query refetches.
  useEffect(() => {
    workspaceWriteLeaseStore.getState().bindExecutionRoot(executionRoot);
  }, [executionRoot]);

  // Syncs Git status, serialized OS `.git` watcher, and external refresh triggers strictly when execution root identity changes.
  useEffect(() => {
    const boundRoot =
      workspaceId && rootKey
        ? { workspaceId, worktreePath, rootKey, executionRootKey }
        : null;
    const controller = createWorkspaceGitSyncController({
      executionRoot: boundRoot,
      watchCoordinator: defaultSerializedGitWatcher,
      onWorkspaceMetadataChanged: () => {
        void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
        if (worktreePath) {
          void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
        }
      },
    });
    void controller.start();
    return () => {
      controller.dispose();
    };
  }, [executionRootKey, queryClient, rootKey, workspaceId, worktreePath]);

  // Releases the backend `.git` metadata watcher through the shared serializer when the root shell unmounts.
  useEffect(
    () => () => {
      void defaultSerializedGitWatcher.requestWatch(null);
    },
    [],
  );

  const gitStatusByPath = useMemo(
    () => projectGitStatusByPath(status),
    [status],
  );

  return {
    gitStatusByPath,
  };
}
