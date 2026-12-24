/**
 * Read-only hook resolving whether an enabled built-in agent needs an official-channel CLI command
 * right now (missing program, unsupported version, or an update reported by the cached marketplace
 * catalog) and loading that single install/upgrade command (ADR 0001). Never runs background installers.
 */
import type {
  CliCommandGuidance,
  MarketplaceCatalogSnapshot,
} from "@pamu/contracts";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getMarketplaceCommandGuidance } from "@/agent/marketplace";
import { isBuiltinProviderId } from "@/features/providers/providerDescriptorUi";
import { useSafeQueryClient } from "@/lib/queryClient";
import { MARKETPLACE_CATALOG_QUERY_KEY } from "@/state";
import {
  type ProviderReadiness,
  resolveGuidanceAction,
} from "./providerReadiness";

export interface UseProviderCliGuidanceParams {
  providerKind: string;
  readiness: ProviderReadiness;
  enabled?: boolean;
}

// Reads the newer upstream version for a built-in agent from the cached catalog without triggering a fetch.
function useCachedLatestVersion(providerKind: string): string | null {
  const queryClient = useSafeQueryClient();
  const catalog = useQuery<MarketplaceCatalogSnapshot>(
    { queryKey: MARKETPLACE_CATALOG_QUERY_KEY, queryFn: skipToken },
    queryClient,
  );
  const entry = catalog.data?.entries.find(
    (item) => item.origin === "builtin" && item.providerKind === providerKind,
  );
  return entry?.versionState === "update_available"
    ? (entry.latestVersion ?? null)
    : null;
}

// Loads the install or upgrade command only when the enabled agent is missing, unsupported, or outdated.
export function useProviderCliGuidance({
  providerKind,
  readiness,
  enabled = true,
}: UseProviderCliGuidanceParams) {
  const latestVersion = useCachedLatestVersion(providerKind);
  const action =
    enabled && isBuiltinProviderId(providerKind)
      ? resolveGuidanceAction(readiness, latestVersion !== null)
      : null;
  const [guidance, setGuidance] = useState<CliCommandGuidance | null>(null);

  useEffect(() => {
    setGuidance(null);
    if (!action) return;

    let cancelled = false;
    void getMarketplaceCommandGuidance({ agentId: providerKind, action })
      .then((next) => {
        if (!cancelled) setGuidance(next);
      })
      .catch(() => {
        if (!cancelled) setGuidance(null);
      });

    return () => {
      cancelled = true;
    };
  }, [action, providerKind]);

  return {
    guidance: action ? guidance : null,
    latestVersion: enabled && readiness.cliAvailable ? latestVersion : null,
  };
}
