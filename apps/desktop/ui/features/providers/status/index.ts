/**
 * Narrow facade for provider instance runtime readiness, capability matrices, auth controls, and CLI guidance hooks.
 */
export {
  AcpAuthMethodsPanel,
  buildEnvVarSecretUpdateInput,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
  shouldShowAcpAuthPanel,
} from "./AcpAuthMethodsPanel";

export {
  DEFAULT_DRIVER_CAPABILITIES,
  getDefaultDriverCapabilities,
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
