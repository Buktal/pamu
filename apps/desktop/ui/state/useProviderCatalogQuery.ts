/**
 * Shared on-demand React Query hook for `listProviderCatalog` across the composer picker
 * and Settings -> Agent Management -> Models card.
 * Preserves previous non-empty snapshots via `keepPreviousData` across custom-model edits
 * and merges fresh snapshots cleanly so transient failures never wipe discovered models.
 */

import type {
  ModelInfo,
  ProviderCatalogSnapshot,
  ProviderInstanceConfig,
  ProviderLaunchSpec,
} from "@pamu/contracts";
import {
  isCancelledError,
  keepPreviousData,
  type QueryClient,
  useQuery,
} from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { listProviderCatalog } from "@/agent/client";
import {
  buildInstanceProviderSettings,
  computeInstanceEnvironmentFingerprint,
} from "@/lib/providerDescriptors";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  PROVIDER_CATALOG_QUERY_PREFIX,
  providerCatalogQueryKey,
} from "./queries";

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
export const PROVIDER_CATALOG_GC_MS = 15 * 60 * 1000;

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

// Builds the canonical React Query key for a provider instance including its environment fingerprint.
export function buildProviderCatalogKeyForInstance(
  instance: ProviderInstanceConfig,
  workspacePath: string | null,
) {
  return providerCatalogQueryKey(
    buildInstanceProviderSettings(instance),
    workspacePath,
    computeInstanceEnvironmentFingerprint(instance.environment),
  );
}

// Reads cached non-empty models for one instance and workspace while strictly preserving
// config and Official Login vs API Key environment-fingerprint isolation.
export function readCachedProviderModels(
  queryClient: QueryClient,
  instance: ProviderInstanceConfig | undefined,
  workspacePath: string | null,
): readonly ModelInfo[] | undefined {
  if (!instance) return undefined;
  const exactKey = buildProviderCatalogKeyForInstance(instance, workspacePath);
  const exact = queryClient.getQueryData<ProviderCatalogSnapshot>(exactKey);
  if (exact && exact.models.length > 0) {
    return exact.models;
  }
  if (workspacePath !== null) {
    const unscoped = queryClient.getQueryData<ProviderCatalogSnapshot>(
      buildProviderCatalogKeyForInstance(instance, null),
    );
    if (unscoped && unscoped.models.length > 0) {
      return unscoped.models;
    }
  }
  const entries = queryClient.getQueriesData<ProviderCatalogSnapshot>({
    queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
  });
  for (const [key, snapshot] of entries) {
    if (!snapshot || snapshot.models.length === 0) continue;
    if (
      Array.isArray(key) &&
      key.length === exactKey.length &&
      key[1] === exactKey[1] &&
      key[2] === exactKey[2] &&
      key[3] === exactKey[3] &&
      key[4] === exactKey[4] &&
      key[5] === exactKey[5] &&
      key[7] === exactKey[7]
    ) {
      return snapshot.models;
    }
  }
  return undefined;
}

// Proactively prefetches one provider instance's catalog into the shared React Query cache,
// deduplicating in-flight/fresh entries and degrading silently on startup errors without poisoning cache.
export async function prefetchProviderCatalog(
  queryClient: QueryClient,
  params: {
    instance: ProviderInstanceConfig;
    workspacePath: string | null;
  },
): Promise<ProviderCatalogSnapshot | null> {
  const { instance, workspacePath } = params;
  const queryKey = buildProviderCatalogKeyForInstance(instance, workspacePath);
  const state = queryClient.getQueryState<ProviderCatalogSnapshot>(queryKey);
  if (state?.fetchStatus === "fetching") {
    return state.data ?? null;
  }
  const existing = state?.data;
  const isFresh =
    existing !== undefined &&
    existing.error === null &&
    !existing.stale &&
    (existing.models.length > 0 || existing.fetchedAt !== null) &&
    Date.now() - (state?.dataUpdatedAt ?? 0) < PROVIDER_CATALOG_STALE_MS;
  if (isFresh) {
    return existing;
  }

  const targetWorkspace = workspacePath?.trim() ?? "";
  await queryClient.prefetchQuery<ProviderCatalogSnapshot>({
    queryKey,
    staleTime: PROVIDER_CATALOG_STALE_MS,
    gcTime: PROVIDER_CATALOG_GC_MS,
    retry: false,
    queryFn: async () => {
      const previous =
        queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey);
      const next = await listProviderCatalog({
        instanceId: instance.id,
        workspacePath: targetWorkspace || null,
        forceRefresh: false,
      });
      if (
        next.error !== null &&
        next.models.length === 0 &&
        next.slashCommands.length === 0
      ) {
        throw new Error(next.error);
      }
      return mergeCatalogSnapshots(previous, next, false);
    },
  });
  return queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey) ?? null;
}

const pendingForceRefreshByClient = new WeakMap<
  QueryClient,
  Map<string, number>
>();
const inflightForceRefreshByClient = new WeakMap<
  QueryClient,
  Map<string, Promise<ProviderCatalogSnapshot>>
>();

function getOrCreateClientMap<V>(
  store: WeakMap<QueryClient, Map<string, V>>,
  queryClient: QueryClient,
): Map<string, V> {
  let map = store.get(queryClient);
  if (!map) {
    map = new Map<string, V>();
    store.set(queryClient, map);
  }
  return map;
}

// Acquires a per-QueryClient ref-counted force-refresh token so overlapping refreshes stay isolated.
function acquirePendingForceRefresh(
  queryClient: QueryClient,
  serializedKey: string,
): () => void {
  const counts = getOrCreateClientMap(pendingForceRefreshByClient, queryClient);
  counts.set(serializedKey, (counts.get(serializedKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (counts.get(serializedKey) ?? 0) - 1;
    if (remaining <= 0) {
      counts.delete(serializedKey);
    } else {
      counts.set(serializedKey, remaining);
    }
  };
}

// Returns true while at least one explicit force-refresh call is active for `(queryClient, serializedKey)`.
function hasPendingForceRefresh(
  queryClient: QueryClient,
  serializedKey: string,
): boolean {
  return (
    (pendingForceRefreshByClient.get(queryClient)?.get(serializedKey) ?? 0) > 0
  );
}

// Fetches and merges one provider catalog snapshot with consistent error normalization.
async function fetchCatalogSnapshot(params: {
  queryClient: QueryClient;
  queryKey: ReturnType<typeof providerCatalogQueryKey>;
  instanceId: string;
  targetWorkspace: string;
  forceRefresh: boolean;
  formatError?: (error: unknown) => string;
}): Promise<ProviderCatalogSnapshot> {
  const {
    queryClient,
    queryKey,
    instanceId,
    targetWorkspace,
    forceRefresh,
    formatError,
  } = params;
  const previous = queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey);
  try {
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
}

// Fetches a fresh catalog snapshot using an explicit saved instance's canonical query key,
// coalescing overlapping forced refreshes per `(queryClient, key)` and absorbing external cancellation.
export async function refreshProviderCatalogForInstance(
  queryClient: QueryClient,
  params: {
    instance: ProviderInstanceConfig;
    workspacePath: string | null;
    formatError?: (error: unknown) => string;
  },
): Promise<ProviderCatalogSnapshot> {
  const { instance, workspacePath, formatError } = params;
  const targetWorkspace = workspacePath?.trim() ?? "";
  const queryKey = buildProviderCatalogKeyForInstance(instance, workspacePath);
  const serializedKey = JSON.stringify(queryKey);
  const inflightMap = getOrCreateClientMap(
    inflightForceRefreshByClient,
    queryClient,
  );
  const existing = inflightMap.get(serializedKey);
  if (existing) {
    return existing;
  }
  const release = acquirePendingForceRefresh(queryClient, serializedKey);
  let promiseRef: Promise<ProviderCatalogSnapshot> | undefined;
  const promise = (async (): Promise<ProviderCatalogSnapshot> => {
    try {
      await queryClient.cancelQueries({ queryKey, exact: true });
      return await queryClient.fetchQuery<ProviderCatalogSnapshot>({
        queryKey,
        staleTime: 0,
        gcTime: PROVIDER_CATALOG_GC_MS,
        retry: false,
        queryFn: () =>
          fetchCatalogSnapshot({
            queryClient,
            queryKey,
            instanceId: instance.id,
            targetWorkspace,
            forceRefresh: true,
            formatError,
          }),
      });
    } catch (error) {
      if (isCancelledError(error)) {
        return (
          queryClient.getQueryData<ProviderCatalogSnapshot>(queryKey) ??
          EMPTY_CATALOG_SNAPSHOT
        );
      }
      throw error;
    } finally {
      if (promiseRef && inflightMap.get(serializedKey) === promiseRef) {
        inflightMap.delete(serializedKey);
      }
      release();
    }
  })();
  promiseRef = promise;
  inflightMap.set(serializedKey, promise);
  return promise;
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
        const serializedKey = JSON.stringify(queryKey);
        const pendingForced = hasPendingForceRefresh(
          queryClient,
          serializedKey,
        );
        const forceRefresh = forceRefreshRef.current || pendingForced;
        forceRefreshRef.current = false;
        const instanceId =
          settings.instanceId?.trim() || settings.provider.trim();
        return fetchCatalogSnapshot({
          queryClient,
          queryKey,
          instanceId,
          targetWorkspace,
          forceRefresh,
          formatError,
        });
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
