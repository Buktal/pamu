/**
 * Public entry point for the Providers management domain: first-launch onboarding,
 * settings setup panel, static provider metadata, instance readiness, and capabilities.
 */

export { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
export { OnboardingView } from "./OnboardingView";
export { ProviderSetupPanel } from "./ProviderSetupPanel";
export {
  buildInstanceProviderSettings,
  createDefaultProviderConfig,
  PROVIDER_UI_CATALOG,
  resolveAccentDotClass,
  resolveInstanceSwitcherLabel,
} from "./providerDescriptorUi";
export {
  AcpAuthMethodsPanel,
  buildEnvVarSecretUpdateInput,
  DEFAULT_PROVIDER_CAPABILITIES,
  getDefaultProviderCapabilities,
  isInitialOnboardingProbing,
  type ProviderInstanceState,
  readinessBadgeSpec,
  runAgentAuthFlow,
  shouldShowAcpAuthPanel,
  shouldShowFirstLaunchOnboarding,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status";
