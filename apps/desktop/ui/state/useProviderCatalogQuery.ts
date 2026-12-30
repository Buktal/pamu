/**
 * Shared on-demand React Query hook for `listProviderCatalog` across the composer picker
 * and Settings -> Agent Management -> Models card.
 * Preserves previous non-empty snapshots via `keepPreviousData` across custom-model edits
 * and merges fresh snapshots cleanly so transient failures never wipe discovered models.
 */

import type {
  ProviderCatalogSnapshot,
  ProviderLaunchSpec,
} from "@pamu/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { listProviderCatalog } from "@/agent/client";
import { useSafeQueryClient } from "@/lib/queryClient";
import { providerCatalogQueryKey } from "./queries";

const EMPTY_CATALOG_SNAPSHOT: ProviderCatalogSnapshot = {
  models: [],
  slashCommands: [],
  fetchedAt: null,
  stale: false,
  error: null,
};

/** React Query freshness window for provider model/command catalogs (5 minutes). */
const PROVIDER_CATALOG_STALE_MS = 5 * 60 * 1000;

/** Bounded React Query garbage-collection window for inactive catalog entries (15 minutes). */
const PROVIDER_CATALOG_GC_MS = 15 * 60 * 1000;

// Merges a fresh catalog snapshot with any previous non-empty snapshot so passive transient
// failures never wipe lists, while explicit forceRefresh failures clear stale models.
function mergeCatalogSnapshots(
  previous: ProviderCatalogSnapshot | undefined,
  next: ProviderCatalogSnapshot,
  forceRefresh: boolean,
): ProviderCatalogSnapshot {
  if (forceRefresh && next.error !== null && next.models.length === 0) {
    return next;
  }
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

interface UseProviderCatalogQueryParams {
  settings: ProviderLaunchSpec;
  workspacePath: string | null;
  enabled: boolean;
  /** Optional non-secret fingerprint of instance environment (e.g. API key / Base URL mode). */
  environmentFingerprint?: string;
  /** When true, allows probing with `workspacePath: null` (Settings falls back to data directory). */
  allowNullWorkspace?: boolean;
  /** Formats thrown transport errors into user-facing copy (kept injected to avoid importing i18n in `ui/state/`). */
  formatError?: (error: unknown) => string;
}

export interface UseProviderCatalogQueryResult {
  snapshot: ProviderCatalogSnapshot;
  isLoading: boolean;
  isRefreshing: boolean;
  refresh: () => Promise<void>;
  ensureLoaded: () => Promise<ProviderCatalogSnapshot>;
}

// Loads a provider's models and native slash commands strictly on demand via React Query.
export function useProviderCatalogQuery({
  settings,
  workspacePath,
  enabled,
  environmentFingerprint = "",
  allowNullWorkspace = false,
  formatError,
}: UseProviderCatalogQueryParams): UseProviderCatalogQueryResult {
  const queryClient = useSafeQueryClient();
  const targetWorkspace = workspacePath?.trim() ?? "";
  const canQuery = allowNullWorkspace || targetWorkspace.length > 0;
  const queryKey = providerCatalogQueryKey(
    settings,
    workspacePath,
    environmentFingerprint,
  );
  const forceRefreshRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const query = useQuery<ProviderCatalogSnapshot>(
    {
      queryKey,
      enabled: enabled && canQuery,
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
            workspacePath: targetWorkspace || null,
            forceRefresh,
          });
          return mergeCatalogSnapshots(previous, next, forceRefresh);
        } catch (error) {
          const base = forceRefresh
            ? EMPTY_CATALOG_SNAPSHOT
            : (previous ?? EMPTY_CATALOG_SNAPSHOT);
          const message = formatError
            ? formatError(error)
            : error instanceof Error && error.message
              ? error.message
              : "Catalog refresh failed";
          return {
            ...base,
            stale: true,
            error: message,
          };
        }
      },
    },
    queryClient,
  );

  // Explicitly forces a fresh provider catalog probe bypassing both renderer and Rust TTL caches.
  const refresh = useCallback(async () => {
    if (!canQuery) return;
    forceRefreshRef.current = true;
    setIsRefreshing(true);
    try {
      await query.refetch();
    } finally {
      forceRefreshRef.current = false;
      setIsRefreshing(false);
    }
  }, [canQuery, query]);

  // Ensures catalog data is loaded at least once on demand without forcing a live TTL bypass.
  const ensureLoaded =
    useCallback(async (): Promise<ProviderCatalogSnapshot> => {
      const cached =
        queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey);
      if (cached && (cached.models.length > 0 || cached.fetchedAt !== null)) {
        return cached;
      }
      if (!canQuery) {
        return cached ?? EMPTY_CATALOG_SNAPSHOT;
      }
      const result = await query.refetch();
      return result.data ?? EMPTY_CATALOG_SNAPSHOT;
    }, [canQuery, query, queryClient, queryKey]);

  return {
    snapshot: query.data ?? EMPTY_CATALOG_SNAPSHOT,
    isLoading: query.isFetching && !isRefreshing && !query.isPlaceholderData,
    isRefreshing,
    refresh,
    ensureLoaded,
  };
}
