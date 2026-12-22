/**
 * On-demand React Query hook querying `listProviderCatalog` for one `(ProviderLaunchSpec, workspacePath)` pair.
 * Never probes on cold startup (`enabled` stays false until a popover opens or the user explicitly refreshes),
 * caches snapshots via `@tanstack/react-query` (`staleTime: 5 min`, bounded `gcTime`), and preserves
 * previous non-empty models/commands during refresh or failure.
 */

import type {
  ProviderCatalogSnapshot,
  ProviderLaunchSpec,
} from "@pamu/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { listProviderCatalog } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import { clearAppQueryClient, useSafeQueryClient } from "@/lib/queryClient";

const EMPTY_CATALOG_SNAPSHOT: ProviderCatalogSnapshot = {
  models: [],
  slashCommands: [],
  fetchedAt: null,
  stale: false,
  error: null,
};

/** React Query freshness window for provider model/command catalogs (5 minutes). */
export const PROVIDER_CATALOG_STALE_MS = 5 * 60 * 1000;

/** Bounded React Query garbage-collection window for inactive catalog entries (15 minutes). */
const PROVIDER_CATALOG_GC_MS = 15 * 60 * 1000;

// Computes a deterministic non-secret fingerprint for an optional typed driver configuration block.
function computeDriverConfigKey(
  driverConfig: ProviderLaunchSpec["driverConfig"],
): string {
  if (!driverConfig) return "";
  switch (driverConfig.driver) {
    case "claude":
      return `claude|${driverConfig.binaryPath ?? ""}|${driverConfig.homePath ?? ""}|${driverConfig.customModels.join(",")}`;
    case "codex":
      return `codex|${driverConfig.binaryPath ?? ""}|${driverConfig.homePath ?? ""}|${driverConfig.shadowHomePath ?? ""}|${driverConfig.customModels.join(",")}`;
    case "antigravity":
      return `antigravity|${driverConfig.binaryPath ?? ""}|${driverConfig.authMethod}|${driverConfig.apiKeySecretRef ?? ""}|${driverConfig.gcpProject ?? ""}|${driverConfig.gcpLocation ?? ""}|${driverConfig.customModels.join(",")}`;
    case "opencode":
      return `opencode|${driverConfig.binaryPath ?? ""}|${driverConfig.serverUrl ?? ""}|${driverConfig.serverPasswordSecretRef ?? ""}|${driverConfig.customModels.join(",")}`;
    case "pi":
      return `pi|${driverConfig.binaryPath ?? ""}|${driverConfig.launchArgs ?? ""}|${driverConfig.customModels.join(",")}`;
    case "acp":
      return `acp|${driverConfig.source}|${driverConfig.agentId ?? ""}|${driverConfig.commandPath ?? ""}|${driverConfig.commandArgs.join("\0")}|${driverConfig.authMethodId ?? ""}|${driverConfig.distribution ?? ""}|${driverConfig.customModels.join(",")}`;
  }
}

// Builds a stable normalized React Query key for one provider instance, its config fingerprint, and workspace path.
export function buildProviderCatalogQueryKey(
  settings: ProviderLaunchSpec,
  workspacePath: string | null,
) {
  const provider = settings.provider.trim().toLowerCase();
  const instanceId = settings.instanceId?.trim().toLowerCase() || provider;
  const exe = settings.executablePath?.trim().toLowerCase() ?? "";
  const url = settings.serverUrl?.trim().toLowerCase() ?? "";
  const fingerprint = computeDriverConfigKey(settings.driverConfig);
  const ws =
    workspacePath
      ?.trim()
      .replace(/[\\/]+$/, "")
      .toLowerCase() ?? "";
  return [
    "provider-catalog",
    provider,
    instanceId,
    exe,
    url,
    fingerprint,
    ws,
  ] as const;
}

// Merges a fresh catalog snapshot with any previous non-empty snapshot so transient empty/error refreshes never wipe lists.
function mergeCatalogSnapshots(
  previous: ProviderCatalogSnapshot | undefined,
  next: ProviderCatalogSnapshot,
): ProviderCatalogSnapshot {
  return {
    models:
      next.models.length > 0 ? next.models : (previous?.models ?? next.models),
    slashCommands:
      next.slashCommands.length > 0
        ? next.slashCommands
        : (previous?.slashCommands ?? next.slashCommands),
    fetchedAt: next.fetchedAt ?? previous?.fetchedAt ?? null,
    stale: next.stale,
    error: next.error,
  };
}

// Clears cached provider catalog entries on the fallback QueryClient (used by unit tests between cases).
export function clearRendererCatalogCache(): void {
  clearAppQueryClient();
}

export interface UseProviderCatalogParams {
  settings: ProviderLaunchSpec;
  workspacePath: string | null;
  enabled: boolean;
}

export interface UseProviderCatalogResult {
  snapshot: ProviderCatalogSnapshot;
  isLoading: boolean;
  isRefreshing: boolean;
  refresh: () => Promise<void>;
  ensureLoaded: () => Promise<ProviderCatalogSnapshot>;
}

// Loads a provider's models and native slash commands strictly on demand via React Query.
export function useProviderCatalog({
  settings,
  workspacePath,
  enabled,
}: UseProviderCatalogParams): UseProviderCatalogResult {
  const queryClient = useSafeQueryClient();
  const targetWorkspace = workspacePath?.trim() ?? "";
  const queryKey = buildProviderCatalogQueryKey(settings, workspacePath);
  const forceRefreshRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const query = useQuery<ProviderCatalogSnapshot>(
    {
      queryKey,
      enabled: enabled && targetWorkspace.length > 0,
      staleTime: PROVIDER_CATALOG_STALE_MS,
      gcTime: PROVIDER_CATALOG_GC_MS,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
      placeholderData: keepPreviousData,
      queryFn: async () => {
        const forceRefresh = forceRefreshRef.current;
        forceRefreshRef.current = false;
        const previous =
          queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey);
        try {
          const instanceId =
            settings.instanceId?.trim() || settings.provider.trim();
          const next = await listProviderCatalog({
            instanceId,
            workspacePath: targetWorkspace,
            forceRefresh,
          });
          return mergeCatalogSnapshots(previous, next);
        } catch (error) {
          const base = previous ?? EMPTY_CATALOG_SNAPSHOT;
          return {
            ...base,
            stale: true,
            error: extractErrorMessage(error) || "Catalog refresh failed",
          };
        }
      },
    },
    queryClient,
  );

  // Explicitly forces a fresh provider catalog probe bypassing both renderer and Rust TTL caches.
  const refresh = useCallback(async () => {
    if (!targetWorkspace) return;
    forceRefreshRef.current = true;
    setIsRefreshing(true);
    try {
      await query.refetch();
    } finally {
      forceRefreshRef.current = false;
      setIsRefreshing(false);
    }
  }, [query, targetWorkspace]);

  // Ensures catalog data is loaded at least once on demand without forcing a live TTL bypass.
  const ensureLoaded =
    useCallback(async (): Promise<ProviderCatalogSnapshot> => {
      const cached =
        queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey);
      if (cached && (cached.models.length > 0 || cached.fetchedAt !== null)) {
        return cached;
      }
      if (!targetWorkspace) {
        return cached ?? EMPTY_CATALOG_SNAPSHOT;
      }
      const result = await query.refetch();
      return result.data ?? EMPTY_CATALOG_SNAPSHOT;
    }, [query, queryClient, queryKey, targetWorkspace]);

  return {
    snapshot: query.data ?? EMPTY_CATALOG_SNAPSHOT,
    isLoading: query.isFetching && !isRefreshing,
    isRefreshing,
    refresh,
    ensureLoaded,
  };
}
