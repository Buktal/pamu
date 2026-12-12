/**
 * Re-exports shared workspace/thread React Query hooks from `@/state` and adds
 * active selection & command-busy selectors for the workspace domain.
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useEffect, useMemo } from "react";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  THREADS_QUERY_KEY,
  useArchivedThreadsQuery,
  useNavigationStore,
  useThreadsQuery,
  useWorkspacesQuery,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import {
  reconcileActiveWorkspaceSelection,
  selectRelocatedWorkspace,
  useWorkspaceCommandStore,
} from "./workspaceCommands";

export {
  ARCHIVED_THREADS_QUERY_KEY,
  selectRelocatedWorkspace,
  THREADS_QUERY_KEY,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
  WORKSPACES_QUERY_KEY,
};

// Resolves the currently selected Workspace object from `workspaces` and `navigationStore`.
export function useActiveWorkspace(
  workspaces: readonly Workspace[],
): Workspace | null {
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  return useMemo(
    () => workspaces.find((ws) => ws.id === activeWorkspaceId) ?? null,
    [activeWorkspaceId, workspaces],
  );
}

// Resolves the currently selected Thread across active and archived lists so archived threads open read-only.
export function useActiveThread(
  threads: readonly Thread[],
  archivedThreads: readonly Thread[],
): Thread | null {
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  return useMemo(
    () =>
      threads.find((thread) => thread.id === activeThreadId) ??
      archivedThreads.find((thread) => thread.id === activeThreadId) ??
      null,
    [activeThreadId, archivedThreads, threads],
  );
}

// Reconciles `activeWorkspaceId` whenever the recent workspaces list changes (mounted once at app root).
export function useActiveWorkspaceSync(workspaces: readonly Workspace[]): void {
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  useEffect(() => {
    void activeWorkspaceId;
    reconcileActiveWorkspaceSelection(workspaces);
  }, [activeWorkspaceId, workspaces]);
}

// Returns whether any workspace or thread lifecycle command is currently in flight across the app.
export function useWorkspaceCommandBusy(): boolean {
  return useWorkspaceCommandStore((state) => state.pendingCount > 0);
}
