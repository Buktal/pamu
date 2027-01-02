/**
 * Re-exports shared workspace/thread React Query hooks from `@/state` and adds
 * active selection & command-busy selectors for the workspace domain.
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useEffect, useMemo } from "react";
import {
  useNavigationStore,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/state";
import {
  reconcileActiveWorkspaceSelection,
  useWorkspaceCommandStore,
  workspaceCommandScope,
} from "./workspaceCommands";

export { useThreadsQuery, useWorkspacesQuery };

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

// Returns whether a command is in flight for `workspaceId` (or globally when omitted).
export function useWorkspaceCommandBusy(workspaceId?: string | null): boolean {
  return useWorkspaceCommandStore((state) => {
    if (workspaceId === undefined) return state.pendingCount > 0;
    if (workspaceId === null) return false;
    return (state.pendingByScope[workspaceCommandScope(workspaceId)] ?? 0) > 0;
  });
}
