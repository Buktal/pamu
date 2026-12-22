/**
 * Public entry point for the Providers management domain: first-launch onboarding,
 * settings setup panel, static driver metadata, instance readiness, and capabilities.
 */

export { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
export { OnboardingView } from "./OnboardingView";
export { ProviderDetailSection } from "./ProviderDetailSection";
export { ProviderSetupPanel } from "./ProviderSetupPanel";
export {
  buildInstanceProviderSettings,
  createDefaultDriverConfig,
  PROVIDER_DRIVER_CATALOG,
  resolveAccentDotClass,
  resolveInstanceSwitcherLabel,
} from "./providerDrivers";
export {
  AcpAuthMethodsPanel,
  buildEnvVarSecretUpdateInput,
  DEFAULT_DRIVER_CAPABILITIES,
  getDefaultDriverCapabilities,
  isInitialOnboardingProbing,
  type ProviderInstanceState,
  readinessBadgeSpec,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
  shouldShowAcpAuthPanel,
  shouldShowFirstLaunchOnboarding,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status";
