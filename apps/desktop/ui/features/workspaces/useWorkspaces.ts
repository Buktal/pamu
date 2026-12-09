/**
 * Focused read-only React Query hooks for recent workspaces, active threads, and archived threads.
 * All workspace and thread mutations live in headless `workspaceCommands.ts`.
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import {
  listArchivedThreads,
  listThreads,
  listWorkspaces,
} from "@/agent/client";
import { useNavigationStore } from "@/state";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  reconcileActiveWorkspaceSelection,
  selectRelocatedWorkspace,
  THREADS_QUERY_KEY,
  useWorkspaceCommandStore,
  WORKSPACES_QUERY_KEY,
} from "./workspaceCommands";

export {
  ARCHIVED_THREADS_QUERY_KEY,
  selectRelocatedWorkspace,
  THREADS_QUERY_KEY,
  WORKSPACES_QUERY_KEY,
};

const EMPTY_WORKSPACES: Workspace[] = [];
const EMPTY_THREADS: Thread[] = [];

// Subscribes to the recent workspaces list via React Query.
export function useWorkspacesQuery() {
  const query = useQuery({
    queryKey: WORKSPACES_QUERY_KEY,
    queryFn: listWorkspaces,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
  return {
    workspaces: query.data ?? EMPTY_WORKSPACES,
    isLoading: query.isLoading,
  };
}

// Subscribes to active (non-archived) threads across workspaces via React Query.
export function useThreadsQuery() {
  const query = useQuery({
    queryKey: THREADS_QUERY_KEY,
    queryFn: listThreads,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
  return {
    threads: query.data ?? EMPTY_THREADS,
    isLoading: query.isLoading,
  };
}

// Subscribes to archived read-only threads across workspaces via React Query.
export function useArchivedThreadsQuery() {
  const query = useQuery({
    queryKey: ARCHIVED_THREADS_QUERY_KEY,
    queryFn: () => listArchivedThreads(),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
  return {
    archivedThreads: query.data ?? EMPTY_THREADS,
    isLoading: query.isLoading,
  };
}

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
