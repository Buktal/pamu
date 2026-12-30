/**
 * Narrow facade for provider instance runtime readiness, capability matrices, auth controls, and CLI guidance hooks.
 */
export {
  AcpAuthMethodsPanel,
  buildEnvVarSecretUpdateInput,
  runAgentAuthFlow,
  shouldShowAcpAuthPanel,
} from "./AcpAuthMethodsPanel";

export {
  DEFAULT_PROVIDER_CAPABILITIES,
  getDefaultProviderCapabilities,
} from "./providerCapabilitiesModel";
export {
  isInitialOnboardingProbing,
  readinessBadgeSpec,
  shouldShowFirstLaunchOnboarding,
} from "./providerReadiness";

export {
  type ProviderInstanceState,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./useProviderInstances";
export { useStartupModelCatalogPrefetch } from "./useStartupModelCatalogPrefetch";
