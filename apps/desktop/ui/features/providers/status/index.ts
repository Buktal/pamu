/**
 * Narrow facade for provider instance runtime readiness, capability matrices, auth controls, and CLI guidance hooks.
 */
export {
  AcpAuthMethodsPanel,
  type AcpAuthMethodsPanelProps,
  buildEnvVarSecretUpdateInput,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
  shouldShowAcpAuthPanel,
} from "./AcpAuthMethodsPanel";
export {
  type AntigravityAuthControllerView,
  ProviderAuthSection,
  type ProviderAuthSectionProps,
} from "./ProviderAuthSection";
export {
  ProviderCapabilityMatrix,
  type ProviderCapabilityMatrixProps,
} from "./ProviderCapabilityMatrix";
export {
  ProviderStatusInstallSection,
  type ProviderStatusInstallSectionProps,
} from "./ProviderStatusInstallSection";
export {
  buildCapabilityMatrix,
  type CapabilityMatrixItem,
  type CapabilitySupportState,
  DEFAULT_DRIVER_CAPABILITIES,
  getDefaultDriverCapabilities,
  resolveEffectiveCapabilities,
} from "./providerCapabilitiesModel";
export {
  CHECKING_READINESS,
  deriveProviderReadiness,
  hasAnyWorkbenchReadyInstance,
  type InstanceReadinessMap,
  isInitialOnboardingProbing,
  type ProviderReadiness,
  type ProviderReadinessKind,
  type ReadinessBadgeSpec,
  readinessBadgeSpec,
  resolveActiveInstanceId,
  shouldShowFirstLaunchOnboarding,
} from "./providerReadiness";
export {
  type AntigravityLoginPhase,
  type UseAntigravityAuthParams,
  useAntigravityAuth,
} from "./useAntigravityAuth";
export {
  type UseProviderCliGuidanceParams,
  useProviderCliGuidance,
} from "./useProviderCliGuidance";
export {
  type ProviderInstanceState,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./useProviderInstances";
