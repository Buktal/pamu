/**
 * Public entry point for the Providers management domain: first-launch onboarding,
 * settings setup panel, static driver metadata, instance readiness, and capabilities.
 */
export { AddProviderInstanceDialog } from "./dialogs/AddProviderInstanceDialog";
export { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
export { OnboardingView } from "./OnboardingView";
export { ProviderDetailSection } from "./ProviderDetailSection";
export { ProviderSetupPanel } from "./ProviderSetupPanel";
export {
  ALL_DRIVER_IDS,
  BUILTIN_DRIVER_IDS,
  type BuiltinDriverId,
  buildInstanceProviderSettings,
  createDefaultDriverConfig,
  groupProviderInstances,
  type InstanceSwitcherLabel,
  isBuiltinDriverId,
  isProviderDriverKind,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  PROVIDER_DRIVER_CATALOG,
  type ProviderCommandHint,
  type ProviderDriverMeta,
  resolveAccentDotClass,
  resolveInstanceSwitcherLabel,
} from "./providerDrivers";
export {
  AcpAuthMethodsPanel,
  type AcpAuthMethodsPanelProps,
  buildCapabilityMatrix,
  buildEnvVarSecretUpdateInput,
  type CapabilityMatrixItem,
  type CapabilitySupportState,
  CHECKING_READINESS,
  DEFAULT_DRIVER_CAPABILITIES,
  deriveProviderReadiness,
  getDefaultDriverCapabilities,
  hasAnyWorkbenchReadyInstance,
  type InstanceReadinessMap,
  isInitialOnboardingProbing,
  type ProviderInstanceState,
  type ProviderReadiness,
  type ProviderReadinessKind,
  type ReadinessBadgeSpec,
  readinessBadgeSpec,
  resolveActiveInstanceId,
  resolveEffectiveCapabilities,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
  shouldShowAcpAuthPanel,
  shouldShowFirstLaunchOnboarding,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status";
