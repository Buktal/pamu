/**
 * Synchronizes `workspaceGitStore` and the single-source `workspaceWriteLeaseStore` with the active
 * `ExecutionRoot`, backend `.git` watcher, and unified external-change signals (window focus, Agent turn metadata).
 * Exposes a headless controller keyed strictly on `ExecutionRoot` for deterministic unit testing plus a thin React hook.
 */

import type { GitChangedEvent } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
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
import type { GitFileStatusKind } from "@/features/workspace/workspacePath";
import {
  type ExecutionRootContext,
  type ExecutionRootTarget,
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

// Creates a lifecycle-managed controller binding one `ExecutionRoot` to Git status, `.git` watching, and external signals.
export function createWorkspaceGitSyncController(
  params: WorkspaceGitSyncControllerParams,
): WorkspaceGitSyncController {
  const {
    executionRoot,
    gitStore = workspaceGitStore,
    watchGit = watchWorkspaceGit,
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
    // Idempotently binds the execution root to `gitStore`, starts OS `.git` watching, and attaches external signals.
    start: async () => {
      if (disposed || started) return;
      started = true;
      void gitStore.getState().bindExecutionRoot(executionRoot);
      void watchGit(
        executionRoot?.workspaceId ?? null,
        executionRoot?.worktreePath ?? null,
      ).catch((error) => {
        if (!disposed && executionRoot !== null) {
          appToast.errorFromUnknown(error, "errors.gitWatchFailed");
        }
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

  // Syncs Git status, OS `.git` watcher, and external refresh triggers strictly when execution root identity changes.
  useEffect(() => {
    const boundRoot =
      workspaceId && rootKey
        ? { workspaceId, worktreePath, rootKey, executionRootKey }
        : null;
    const controller = createWorkspaceGitSyncController({
      executionRoot: boundRoot,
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

  // Releases the backend `.git` metadata watcher when the root shell unmounts.
  useEffect(
    () => () => {
      void watchWorkspaceGit(null, null).catch(() => {});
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
