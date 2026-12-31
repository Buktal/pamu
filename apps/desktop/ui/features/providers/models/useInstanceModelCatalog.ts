/**
 * Thin Settings -> Agent Management -> Models wrapper over `useProviderCatalogQuery`.
 * Shares `providerCatalogQueryKey` and `keepPreviousData` with the composer picker so
 * custom-model edits never flash or clear discovered models.
 */

import type { ModelInfo, ProviderInstanceConfig } from "@pamu/contracts";
import { useCallback, useState } from "react";
import { extractErrorMessage } from "@/i18n";
import {
  buildInstanceProviderSettings,
  computeInstanceEnvironmentFingerprint,
} from "@/lib/providerDescriptors";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  refreshProviderCatalogForInstance,
  useProviderCatalogQuery,
} from "@/state";

export interface UseInstanceModelCatalogParams {
  instance: ProviderInstanceConfig;
  workspacePath: string | null;
  enabled: boolean;
}

export interface UseInstanceModelCatalogResult {
  discoveredModels: ModelInfo[];
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  refresh: (targetInstance?: ProviderInstanceConfig) => Promise<void>;
}

const formatCatalogError = (error: unknown) =>
  extractErrorMessage(error) || "Catalog refresh failed";

// Loads CLI-discovered models for the Settings -> Agent Management -> Models card.
export function useInstanceModelCatalog({
  instance,
  workspacePath,
  enabled,
}: UseInstanceModelCatalogParams): UseInstanceModelCatalogResult {
  const queryClient = useSafeQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const catalog = useProviderCatalogQuery({
    settings: buildInstanceProviderSettings(instance),
    workspacePath,
    enabled,
    environmentFingerprint: computeInstanceEnvironmentFingerprint(
      instance.environment,
    ),
    allowNullWorkspace: true,
    formatError: formatCatalogError,
  });

  const refresh = useCallback(
    async (targetInstance?: ProviderInstanceConfig) => {
      if (!targetInstance) {
        await catalog.refresh();
        return;
      }
      setManualRefreshing(true);
      try {
        await refreshProviderCatalogForInstance(queryClient, {
          instance: targetInstance,
          workspacePath,
          formatError: formatCatalogError,
        });
      } finally {
        setManualRefreshing(false);
      }
    },
    [catalog, queryClient, workspacePath],
  );

  return {
    discoveredModels: catalog.snapshot.models,
    isLoading: catalog.isLoading,
    isRefreshing: catalog.isRefreshing || manualRefreshing,
    error: catalog.snapshot.error,
    refresh,
  };
}
