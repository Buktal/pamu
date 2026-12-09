/**
 * React Query hook fetching passive `WorkspaceExtensionsSnapshot` data for either User Global
 * scope or a registered workspace / managed worktree, with explicit cache-bypass refresh.
 */
import type { WorkspaceExtensionsSnapshot } from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { getWorkspaceExtensions } from "@/agent/extensions";

export const EMPTY_EXTENSIONS_SNAPSHOT: WorkspaceExtensionsSnapshot = {
  workspaceId: null,
  executionRoot: null,
  isManagedWorktree: false,
  providerInstanceId: null,
  rules: [],
  rulesTruncated: false,
  skills: [],
  skillsTruncated: false,
  mcpServers: [],
  workspaceMcpTruncated: false,
  nativeConfigNotices: [],
  diagnostics: [],
  untrustedCount: 0,
  failedMcpCount: 0,
  untrustedDigest: "",
};

export interface UseWorkspaceExtensionsParams {
  workspaceId: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  enabled?: boolean;
}

// Builds the deterministic React Query key for a workspace/provider extensions snapshot.
export function workspaceExtensionsQueryKey(
  workspaceId: string | null,
  worktreePath: string | null,
  providerInstanceId: string | null,
) {
  return [
    "workspace-extensions",
    workspaceId ?? "user-global",
    worktreePath ?? "",
    providerInstanceId ?? "",
  ] as const;
}

// Loads passive workspace extensions (rules, skills, external MCPs, diagnostics) with manual refresh.
export function useWorkspaceExtensions({
  workspaceId,
  worktreePath = null,
  providerInstanceId = null,
  enabled = true,
}: UseWorkspaceExtensionsParams) {
  const queryClient = useQueryClient();
  const queryKey = workspaceExtensionsQueryKey(
    workspaceId,
    worktreePath,
    providerInstanceId,
  );

  const query = useQuery({
    queryKey,
    enabled,
    staleTime: 15_000,
    queryFn: () =>
      getWorkspaceExtensions({
        workspaceId,
        worktreePath,
        providerInstanceId,
        forceRefresh: false,
      }),
  });

  const refresh = useCallback(async () => {
    const fresh = await getWorkspaceExtensions({
      workspaceId,
      worktreePath,
      providerInstanceId,
      forceRefresh: true,
    });
    queryClient.setQueryData(queryKey, fresh);
    return fresh;
  }, [providerInstanceId, queryClient, queryKey, workspaceId, worktreePath]);

  return {
    snapshot: query.data ?? EMPTY_EXTENSIONS_SNAPSHOT,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refresh,
  };
}
