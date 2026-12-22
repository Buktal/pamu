/**
 * React Query hook coordinating Agent Marketplace catalog loading, manual update checks,
 * per-agent refresh, independent per-card busy tracking, and on-demand "Add to Pamu" instance creation.
 */
import {
  MAX_PROVIDER_INSTANCES,
  type MarketplaceAgentEntry,
  type MarketplaceCatalogSnapshot,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import {
  listMarketplaceCatalog,
  refreshMarketplaceAgent,
} from "@/agent/marketplace";
import { isDesktopHost } from "@/agent/shell";
import { useSafeQueryClient } from "@/lib/queryClient";
import { useSettingsStore } from "@/state";
import {
  buildMarketplaceInstanceInput,
  resolveConfiguredInstanceIds,
} from "./marketplaceModel";

export const MARKETPLACE_CATALOG_QUERY_KEY = [
  "agent-marketplace-catalog",
] as const;

// Keeps catalog data warm across tab switches; explicit Check Updates forces a fresh host refresh.
const MARKETPLACE_STALE_MS = 60_000;

export type AddAgentToPamuOutcome =
  | { status: "added"; instance: ProviderInstanceConfig }
  | { status: "already_exists"; instanceId: string }
  | { status: "limit_reached"; maxInstances: number }
  | { status: "failed" };

// Returns a new busy-agent set with one agent ID added or removed.
function toggleBusyAgentId(
  prev: ReadonlySet<string>,
  agentId: string,
  busy: boolean,
): ReadonlySet<string> {
  const next = new Set(prev);
  if (busy) {
    next.add(agentId);
  } else {
    next.delete(agentId);
  }
  return next;
}

// Replaces one refreshed agent entry inside the cached marketplace snapshot.
function replaceMarketplaceEntry(
  prev: MarketplaceCatalogSnapshot | undefined,
  updated: MarketplaceAgentEntry,
): MarketplaceCatalogSnapshot | undefined {
  if (!prev) return prev;
  return {
    ...prev,
    entries: prev.entries.map((item) =>
      item.id === updated.id ? updated : item,
    ),
  };
}

// Appends a newly created instance ID to its matching agent entry in the cached snapshot.
function appendConfiguredInstanceId(
  prev: MarketplaceCatalogSnapshot | undefined,
  agentId: string,
  instanceId: string,
): MarketplaceCatalogSnapshot | undefined {
  if (!prev) return prev;
  return {
    ...prev,
    entries: prev.entries.map((item) =>
      item.id === agentId
        ? {
            ...item,
            configuredInstanceIds: [
              ...new Set([...item.configuredInstanceIds, instanceId]),
            ],
          }
        : item,
    ),
  };
}

// Executes the guarded "Add to Pamu" instance creation flow with per-card busy tracking.
async function executeAddAgentToPamu(params: {
  entry: MarketplaceAgentEntry;
  configuredInstances: ProviderInstanceConfig[];
  createProviderInstance: ReturnType<
    typeof useSettingsStore.getState
  >["createProviderInstance"];
  queryClient: ReturnType<typeof useSafeQueryClient>;
  setAgentBusy: (agentId: string, busy: boolean) => void;
}): Promise<AddAgentToPamuOutcome> {
  const {
    entry,
    configuredInstances,
    createProviderInstance,
    queryClient,
    setAgentBusy,
  } = params;
  const existingIds = resolveConfiguredInstanceIds(entry, configuredInstances);
  if (existingIds.length > 0) {
    return { status: "already_exists", instanceId: existingIds[0] };
  }
  if (configuredInstances.length >= MAX_PROVIDER_INSTANCES) {
    return {
      status: "limit_reached",
      maxInstances: MAX_PROVIDER_INSTANCES,
    };
  }

  setAgentBusy(entry.id, true);
  try {
    const created = await createProviderInstance(
      buildMarketplaceInstanceInput(entry),
    );
    if (!created) {
      return { status: "failed" };
    }
    queryClient.setQueryData<MarketplaceCatalogSnapshot>(
      MARKETPLACE_CATALOG_QUERY_KEY,
      (prev) => appendConfiguredInstanceId(prev, entry.id, created.id),
    );
    return { status: "added", instance: created };
  } finally {
    setAgentBusy(entry.id, false);
  }
}

// Coordinates Agent Marketplace catalog queries, per-card busy isolation, and explicit instance addition.
export function useMarketplaceCatalog() {
  const queryClient = useSafeQueryClient();
  const providerInstancesRecord = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const createProviderInstance = useSettingsStore(
    (state) => state.createProviderInstance,
  );
  const [busyAgentIds, setBusyAgentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);

  const configuredInstances = useMemo(
    () => Object.values(providerInstancesRecord),
    [providerInstancesRecord],
  );
  const instanceCount = configuredInstances.length;
  const atInstanceLimit = instanceCount >= MAX_PROVIDER_INSTANCES;

  const catalogQuery = useQuery<MarketplaceCatalogSnapshot>(
    {
      queryKey: MARKETPLACE_CATALOG_QUERY_KEY,
      queryFn: () => listMarketplaceCatalog({ forceRefresh: false }),
      staleTime: MARKETPLACE_STALE_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  // Marks one agent ID busy independently so sibling cards remain fully interactive.
  const setAgentBusy = useCallback((agentId: string, busy: boolean) => {
    setBusyAgentIds((prev) => toggleBusyAgentId(prev, agentId, busy));
  }, []);

  // Forces a fresh registry + local/remote version refresh and updates the query cache.
  const checkUpdates = useCallback(async () => {
    setIsCheckingUpdates(true);
    try {
      const fresh = await listMarketplaceCatalog({ forceRefresh: true });
      queryClient.setQueryData(MARKETPLACE_CATALOG_QUERY_KEY, fresh);
      return fresh;
    } finally {
      setIsCheckingUpdates(false);
    }
  }, [queryClient]);

  // Refreshes a single agent's local discovery & version probe and patches it into the cached catalog.
  const refreshAgent = useCallback(
    async (agentId: string): Promise<MarketplaceAgentEntry | null> => {
      setAgentBusy(agentId, true);
      try {
        const updated = await refreshMarketplaceAgent(agentId);
        queryClient.setQueryData<MarketplaceCatalogSnapshot>(
          MARKETPLACE_CATALOG_QUERY_KEY,
          (prev) => replaceMarketplaceEntry(prev, updated),
        );
        return updated;
      } finally {
        setAgentBusy(agentId, false);
      }
    },
    [queryClient, setAgentBusy],
  );

  // Explicitly adds an agent to Pamu by creating a default enabled instance (enforcing the 64-instance cap).
  const addAgentToPamu = useCallback(
    (entry: MarketplaceAgentEntry) =>
      executeAddAgentToPamu({
        entry,
        configuredInstances,
        createProviderInstance,
        queryClient,
        setAgentBusy,
      }),
    [configuredInstances, createProviderInstance, queryClient, setAgentBusy],
  );

  return {
    snapshot: catalogQuery.data ?? null,
    entries: catalogQuery.data?.entries ?? [],
    isLoading: catalogQuery.isLoading,
    isError: catalogQuery.isError,
    error: catalogQuery.error,
    isCheckingUpdates,
    busyAgentIds,
    configuredInstances,
    instanceCount,
    atInstanceLimit,
    hostActionsAvailable: isDesktopHost(),
    refetch: catalogQuery.refetch,
    checkUpdates,
    refreshAgent,
    addAgentToPamu,
    setAgentBusy,
  };
}
