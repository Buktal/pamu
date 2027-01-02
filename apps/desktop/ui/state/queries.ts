/**
 * Single authoritative registry of TanStack React Query cache keys and shared read-only
 * workspace/thread/extension collection hooks across the desktop renderer.
 */
import type {
  ArchivedThreadSort,
  ArchivedThreadsPage,
  ArchivedWorkspaceCount,
  CustomModelConfig,
  ProviderLaunchSpec,
  Thread,
  UsageDateRange,
  Workspace,
} from "@pamu/contracts";
import {
  type InfiniteData,
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { useMemo } from "react";
import {
  listArchivedThreads,
  listThreads,
  listWorkspaces,
} from "@/agent/client";
import { getWorkspaceExtensions } from "@/agent/extensions";
import { useSafeQueryClient } from "@/lib/queryClient";

export const WORKSPACES_QUERY_KEY = ["workspaces"] as const;
export const THREADS_QUERY_KEY = ["threads"] as const;
export const ARCHIVED_THREADS_QUERY_KEY = ["archived-threads"] as const;
export const SCHEDULED_TASKS_QUERY_KEY = ["scheduled-tasks"] as const;
export const PROVIDER_CATALOG_QUERY_PREFIX = ["provider-catalog"] as const;
export const PROVIDER_DESCRIPTIONS_QUERY_KEY = [
  "agent-provider-descriptions",
] as const;
export const PROVIDER_CAPABILITIES_QUERY_KEY = [
  "agent-provider-capabilities",
] as const;
export const MARKETPLACE_CATALOG_QUERY_KEY = [
  "agent-marketplace-catalog",
] as const;
export const EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY = [
  "external-mcp-user-configs",
] as const;
export const WORKSPACE_EXTENSIONS_QUERY_PREFIX = [
  "workspace-extensions",
] as const;
export const LOCAL_MCP_STATE_QUERY_KEY = ["local-mcp", "state"] as const;
export const LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX = [
  "local-mcp",
  "client-preview",
] as const;
export const CLI_PATH_STATUS_QUERY_KEY = ["shell", "cli-path-status"] as const;
const USAGE_QUERY_KEY = ["usage"] as const;
const USAGE_RUNTIME_STATUS_QUERY_KEY = ["usage", "runtime-status"] as const;

export const ARCHIVE_THREADS_PAGE_SIZE = 50;

const EMPTY_WORKSPACES: Workspace[] = [];
const EMPTY_THREADS: Thread[] = [];
const EMPTY_WORKSPACE_COUNTS: ArchivedWorkspaceCount[] = [];

// Builds the filtered archived-threads React Query key sharing the `ARCHIVED_THREADS_QUERY_KEY` prefix.
export function archivedThreadsFilteredQueryKey(params: {
  workspaceId: string | null;
  query: string;
  sort: ArchivedThreadSort;
}) {
  return [...ARCHIVED_THREADS_QUERY_KEY, params] as const;
}

// Serializes structured custom model entries into a deterministic cache key segment.
function serializeCustomModelsKey(
  models: readonly CustomModelConfig[],
): string {
  return models
    .map(
      (model) =>
        `${model.id}~${model.displayName ?? ""}~${model.supportsVision ? "1" : "0"}~${model.effortLevels.join("+")}~${model.defaultEffort ?? ""}`,
    )
    .join(",");
}

// Computes a deterministic non-secret fingerprint for an optional typed provider configuration block.
function computeProviderConfigKey(
  providerConfig: ProviderLaunchSpec["providerConfig"],
): string {
  if (!providerConfig) return "";
  const modelsKey = serializeCustomModelsKey(providerConfig.customModels);
  switch (providerConfig.providerKind) {
    case "claude":
      return `claude|${providerConfig.binaryPath ?? ""}|${providerConfig.homePath ?? ""}|${modelsKey}`;
    case "codex":
      return `codex|${providerConfig.binaryPath ?? ""}|${providerConfig.homePath ?? ""}|${providerConfig.shadowHomePath ?? ""}|${modelsKey}`;
    case "antigravity":
      return `antigravity|${providerConfig.binaryPath ?? ""}|${providerConfig.authMethod}|${providerConfig.apiKeySecretRef ?? ""}|${providerConfig.gcpProject ?? ""}|${providerConfig.gcpLocation ?? ""}|${modelsKey}`;
    case "opencode":
      return `opencode|${providerConfig.binaryPath ?? ""}|${providerConfig.serverUrl ?? ""}|${providerConfig.serverPasswordSecretRef ?? ""}|${modelsKey}`;
    case "pi":
      return `pi|${providerConfig.binaryPath ?? ""}|${providerConfig.launchArgs ?? ""}|${modelsKey}`;
    case "acp":
      return `acp|${providerConfig.source}|${providerConfig.agentId ?? ""}|${providerConfig.commandPath ?? ""}|${providerConfig.commandArgs.join("\0")}|${providerConfig.authMethodId ?? ""}|${providerConfig.distribution ?? ""}|${modelsKey}`;
  }
}

// Builds the deterministic React Query key for one provider instance's model/command catalog and workspace scope.
export function providerCatalogQueryKey(
  settings: ProviderLaunchSpec,
  workspacePath: string | null,
  environmentFingerprint = "",
) {
  const provider = settings.provider.trim().toLowerCase();
  const instanceId = settings.instanceId?.trim().toLowerCase() || provider;
  const exe = settings.executablePath?.trim().toLowerCase() ?? "";
  const url = settings.serverUrl?.trim().toLowerCase() ?? "";
  const fingerprint = computeProviderConfigKey(settings.providerConfig);
  const ws =
    workspacePath
      ?.trim()
      .replace(/[\\/]+$/, "")
      .toLowerCase() ?? "";
  return [
    ...PROVIDER_CATALOG_QUERY_PREFIX,
    provider,
    instanceId,
    exe,
    url,
    fingerprint,
    ws,
    environmentFingerprint,
  ] as const;
}

// Builds the React Query key (or prefix when fingerprint is omitted) for probing one provider instance.
export function providerProbeQueryKey(
  instanceId: string,
  fingerprint?: string,
) {
  return fingerprint !== undefined
    ? (["agent-probe-instance", instanceId, fingerprint] as const)
    : (["agent-probe-instance", instanceId] as const);
}

// Builds the deterministic React Query key for a workspace/provider extensions snapshot.
function workspaceExtensionsQueryKey(
  workspaceId: string | null,
  worktreePath: string | null,
  providerInstanceId: string | null,
) {
  return [
    ...WORKSPACE_EXTENSIONS_QUERY_PREFIX,
    workspaceId ?? "user-global",
    worktreePath ?? "",
    providerInstanceId ?? "",
  ] as const;
}

// Loads a passive workspace extensions snapshot via the shared React Query cache key and staleness policy.
export function useWorkspaceExtensionsQuery(params: {
  workspaceId: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  enabled?: boolean;
}) {
  const {
    workspaceId,
    worktreePath = null,
    providerInstanceId = null,
    enabled = true,
  } = params;
  const queryClient = useSafeQueryClient();
  const queryKey = workspaceExtensionsQueryKey(
    workspaceId,
    worktreePath,
    providerInstanceId,
  );
  const query = useQuery(
    {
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
    },
    queryClient,
  );
  return { query, queryClient, queryKey };
}

// Builds the React Query key for usage dashboard aggregation queries, or the root usage prefix when omitted.
export function usageQueryKey(
  scope?:
    | { kind: "dashboard" }
    | {
        kind: "dashboard";
        dateRange: UsageDateRange;
        workspaceId: string | null;
      }
    | { kind: "runtime-status" },
) {
  if (!scope) return USAGE_QUERY_KEY;
  if (scope.kind === "runtime-status") return USAGE_RUNTIME_STATUS_QUERY_KEY;
  if (!("dateRange" in scope)) return ["usage", "dashboard"] as const;
  return ["usage", "dashboard", scope.dateRange, scope.workspaceId] as const;
}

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
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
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
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
  };
}

// Subscribes to paginated archived read-only threads via React Query (mounted only inside Archive Management).
export function useArchivedThreadsQuery(params?: {
  workspaceId?: string | null;
  query?: string;
  sort?: ArchivedThreadSort;
  enabled?: boolean;
  keepPrevious?: boolean;
}) {
  const workspaceId = params?.workspaceId ?? null;
  const search = params?.query ?? "";
  const sort = params?.sort ?? "updatedAt";
  const isDefaultBase =
    workspaceId === null && search.length === 0 && sort === "updatedAt";
  const queryKey = isDefaultBase
    ? ARCHIVED_THREADS_QUERY_KEY
    : archivedThreadsFilteredQueryKey({ workspaceId, query: search, sort });

  const infinite = useInfiniteQuery<
    ArchivedThreadsPage,
    Error,
    InfiniteData<ArchivedThreadsPage, number>,
    readonly unknown[],
    number
  >({
    queryKey,
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listArchivedThreads({
        workspaceId,
        query: search.length > 0 ? search : null,
        sort,
        limit: ARCHIVE_THREADS_PAGE_SIZE,
        offset: pageParam,
      }),
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.hasMore) return undefined;
      return allPages.reduce((sum, page) => sum + page.items.length, 0);
    },
    enabled: params?.enabled ?? true,
    staleTime: isDefaultBase ? 15_000 : 10_000,
    refetchOnWindowFocus: false,
    placeholderData: params?.keepPrevious ? keepPreviousData : undefined,
  });

  const pages = infinite.data?.pages;
  const archivedThreads = useMemo(() => {
    if (!pages || pages.length === 0) return EMPTY_THREADS;
    if (pages.length === 1) return pages[0]?.items ?? EMPTY_THREADS;
    const seen = new Set<string>();
    const deduped: Thread[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        deduped.push(item);
      }
    }
    return deduped;
  }, [pages]);
  const latestPage = pages?.[pages.length - 1];
  const firstPage = pages?.[0];

  return {
    archivedThreads,
    totalCount: latestPage?.totalCount ?? firstPage?.totalCount ?? 0,
    hasMore: latestPage?.hasMore ?? false,
    workspaceCounts:
      latestPage?.workspaceCounts ??
      firstPage?.workspaceCounts ??
      EMPTY_WORKSPACE_COUNTS,
    isLoading: infinite.isLoading,
    isError: infinite.isError,
    isPlaceholderData: infinite.isPlaceholderData,
    isFetchingNextPage: infinite.isFetchingNextPage,
    fetchNextPage: infinite.fetchNextPage,
    refetch: infinite.refetch,
  };
}
