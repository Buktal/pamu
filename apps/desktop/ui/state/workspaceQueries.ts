/**
 * Shared read-only React Query keys and hooks for recent workspaces, active threads,
 * and archived threads so any domain can read cached workspace/thread collections without
 * importing sibling feature domains.
 */
import type { Thread, Workspace } from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import {
  listArchivedThreads,
  listThreads,
  listWorkspaces,
} from "@/agent/client";

export const WORKSPACES_QUERY_KEY = ["workspaces"] as const;
export const THREADS_QUERY_KEY = ["threads"] as const;
export const ARCHIVED_THREADS_QUERY_KEY = ["archived-threads"] as const;

const EMPTY_WORKSPACES: Workspace[] = [];
const EMPTY_THREADS: Thread[] = [];

// Drops deleted workspace IDs from a persisted/selected filter so views revert cleanly to all/global scope.
export function resolveExistingWorkspaceId(
  selectedWorkspaceId: string | null,
  workspaces: readonly Pick<Workspace, "id">[],
): string | null {
  if (!selectedWorkspaceId) return null;
  return workspaces.some((ws) => ws.id === selectedWorkspaceId)
    ? selectedWorkspaceId
    : null;
}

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
