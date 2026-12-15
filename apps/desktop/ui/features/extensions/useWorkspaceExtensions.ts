/**
 * React Query hooks resolving shared workspace/provider scope and fetching passive
 * `WorkspaceExtensionsSnapshot` payloads across Rules & Skills and External MCP settings views.
 */
import type {
  ProviderInstanceConfig,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { getWorkspaceExtensions } from "@/agent/extensions";
import {
  resolveExistingWorkspaceId,
  useNavigationStore,
  useSettingsStore,
  useWorkspacesQuery,
} from "@/state";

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

// Resolves a valid configured provider instance ID from explicit selection, app default, or configured order.
export function resolveSelectedExtensionsProviderId(
  selectedId: string | null,
  instances: readonly ProviderInstanceConfig[],
  defaultId: string | null,
): string {
  if (selectedId && instances.some((inst) => inst.id === selectedId)) {
    return selectedId;
  }
  if (defaultId && instances.some((inst) => inst.id === defaultId)) {
    return defaultId;
  }
  return (
    instances.find((inst) => inst.enabled)?.id ?? instances[0]?.id ?? "claude"
  );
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

// Shares workspace and Provider instance scope selection across Rules & Skills and External MCP pages.
export function useExtensionsScope() {
  const { workspaces, isLoading: workspacesLoading } = useWorkspacesQuery();
  const selectedWorkspaceId = useNavigationStore(
    (state) => state.selectedExtensionsWorkspaceId,
  );
  const setSelectedWorkspaceId = useNavigationStore(
    (state) => state.setSelectedExtensionsWorkspaceId,
  );
  const selectedProviderId = useNavigationStore(
    (state) => state.selectedExtensionsProviderInstanceId,
  );
  const setSelectedProviderId = useNavigationStore(
    (state) => state.setSelectedExtensionsProviderInstanceId,
  );
  const providerInstancesRecord = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const defaultProviderId = useSettingsStore(
    (state) => state.settings.defaultProviderInstanceId,
  );

  const providerInstances = useMemo(
    () => Object.values(providerInstancesRecord),
    [providerInstancesRecord],
  );
  const validWorkspaceId = useMemo(
    () => resolveExistingWorkspaceId(selectedWorkspaceId, workspaces),
    [selectedWorkspaceId, workspaces],
  );
  const effectiveProviderId = useMemo(
    () =>
      resolveSelectedExtensionsProviderId(
        selectedProviderId,
        providerInstances,
        defaultProviderId,
      ),
    [defaultProviderId, providerInstances, selectedProviderId],
  );

  useEffect(() => {
    if (
      !workspacesLoading &&
      selectedWorkspaceId !== null &&
      validWorkspaceId === null
    ) {
      setSelectedWorkspaceId(null);
    }
  }, [
    selectedWorkspaceId,
    setSelectedWorkspaceId,
    validWorkspaceId,
    workspacesLoading,
  ]);

  useEffect(() => {
    if (
      selectedProviderId !== null &&
      !providerInstances.some((inst) => inst.id === selectedProviderId)
    ) {
      setSelectedProviderId(null);
    }
  }, [providerInstances, selectedProviderId, setSelectedProviderId]);

  const extensions = useWorkspaceExtensions({
    workspaceId: validWorkspaceId,
    providerInstanceId: effectiveProviderId,
  });

  return {
    workspaces,
    validWorkspaceId,
    setSelectedWorkspaceId,
    providerInstances,
    defaultProviderId,
    effectiveProviderId,
    setSelectedProviderId,
    ...extensions,
  };
}
