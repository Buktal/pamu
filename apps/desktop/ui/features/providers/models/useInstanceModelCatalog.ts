/**
 * Thin Settings -> Agent Management -> Models wrapper over `useProviderCatalogQuery`.
 * Shares `providerCatalogQueryKey` and `keepPreviousData` with the composer picker so
 * custom-model edits never flash or clear discovered models.
 */

import type { ModelInfo, ProviderInstanceConfig } from "@pamu/contracts";
import { extractErrorMessage } from "@/i18n";
import {
  buildInstanceProviderSettings,
  computeInstanceEnvironmentFingerprint,
} from "@/lib/providerDescriptors";
import { useProviderCatalogQuery } from "@/state";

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
  refresh: () => Promise<void>;
}

// Loads CLI-discovered models for the Settings -> Agent Management -> Models card.
export function useInstanceModelCatalog({
  instance,
  workspacePath,
  enabled,
}: UseInstanceModelCatalogParams): UseInstanceModelCatalogResult {
  const catalog = useProviderCatalogQuery({
    settings: buildInstanceProviderSettings(instance),
    workspacePath,
    enabled,
    environmentFingerprint: computeInstanceEnvironmentFingerprint(
      instance.environment,
    ),
    allowNullWorkspace: true,
    formatError: (error) =>
      extractErrorMessage(error) || "Catalog refresh failed",
  });

  return {
    discoveredModels: catalog.snapshot.models,
    isLoading: catalog.isLoading,
    isRefreshing: catalog.isRefreshing,
    error: catalog.snapshot.error,
    refresh: catalog.refresh,
  };
}
