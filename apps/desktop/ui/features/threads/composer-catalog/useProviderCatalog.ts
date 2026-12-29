/**
 * Thin composer wrapper over `useProviderCatalogQuery` requiring an active workspace path
 * and formatting errors with `extractErrorMessage`.
 */

import type { ProviderLaunchSpec } from "@pamu/contracts";
import i18n, { extractErrorMessage } from "@/i18n";
import {
  providerCatalogQueryKey,
  type UseProviderCatalogQueryResult,
  useProviderCatalogQuery,
} from "@/state";

export { providerCatalogQueryKey as buildProviderCatalogQueryKey };

export interface UseProviderCatalogParams {
  settings: ProviderLaunchSpec;
  workspacePath: string | null;
  enabled: boolean;
}

export type UseProviderCatalogResult = UseProviderCatalogQueryResult;

// Loads a provider's models and native slash commands strictly on demand via React Query.
export function useProviderCatalog({
  settings,
  workspacePath,
  enabled,
}: UseProviderCatalogParams): UseProviderCatalogResult {
  return useProviderCatalogQuery({
    settings,
    workspacePath,
    enabled,
    allowNullWorkspace: false,
    formatError: (error) =>
      extractErrorMessage(error) || i18n.t("composer.modelPickerErrorFallback"),
  });
}
