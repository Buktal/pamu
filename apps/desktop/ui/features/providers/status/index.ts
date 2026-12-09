/**
 * Narrow facade for provider instance runtime readiness, capability matrices, auth controls, and installer hooks.
 */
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
  applyInstallProgressEvent,
  type UseProviderInstallerParams,
  useProviderInstaller,
} from "./useProviderInstaller";
export {
  type ProviderInstanceState,
  useProviderInstances,
} from "./useProviderInstances";
