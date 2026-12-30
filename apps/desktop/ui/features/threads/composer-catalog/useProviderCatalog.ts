/**
 * Thin composer wrapper over `useProviderCatalogQuery` requiring an active workspace path
 * and formatting errors with `extractErrorMessage`.
 */

import type { ProviderLaunchSpec } from "@pamu/contracts";
import i18n, { extractErrorMessage } from "@/i18n";
import { computeInstanceEnvironmentFingerprint } from "@/lib/providerDescriptors";
import {
  providerCatalogQueryKey,
  type UseProviderCatalogQueryResult,
  useProviderCatalogQuery,
  useSettingsStore,
} from "@/state";

export { providerCatalogQueryKey as buildProviderCatalogQueryKey };

export interface UseProviderCatalogParams {
  settings: ProviderLaunchSpec;
  workspacePath: string | null;
  enabled: boolean;
  environmentFingerprint?: string;
}

export type UseProviderCatalogResult = UseProviderCatalogQueryResult;

// Loads a provider's models and native slash commands via React Query, sharing cache keys
// and environment-fingerprint isolation with Settings and background startup prefetching.
export function useProviderCatalog({
  settings,
  workspacePath,
  enabled,
  environmentFingerprint,
}: UseProviderCatalogParams): UseProviderCatalogResult {
  const instanceKey = settings.instanceId?.trim() || settings.provider;
  const instanceEnvironment = useSettingsStore(
    (state) => state.settings.providerInstances[instanceKey]?.environment,
  );
  const resolvedEnvironmentFingerprint =
    environmentFingerprint ??
    (instanceEnvironment
      ? computeInstanceEnvironmentFingerprint(instanceEnvironment)
      : "");

  return useProviderCatalogQuery({
    settings,
    workspacePath,
    enabled,
    environmentFingerprint: resolvedEnvironmentFingerprint,
    allowNullWorkspace: false,
    formatError: (error) =>
      extractErrorMessage(error) || i18n.t("composer.modelPickerErrorFallback"),
  });
}
