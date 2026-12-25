/**
 * Public entry point for the Providers management domain: first-launch onboarding,
 * settings setup panel, static provider metadata, instance readiness, and capabilities.
 */

export { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
export { ProviderSetupPanel } from "./ProviderSetupPanel";
export {
  createDefaultProviderConfig,
  PROVIDER_UI_CATALOG,
  resolveAccentDotClass,
} from "./providerDescriptorUi";
export {
  AcpAuthMethodsPanel,
  buildEnvVarSecretUpdateInput,
  DEFAULT_PROVIDER_CAPABILITIES,
  getDefaultProviderCapabilities,
  type ProviderInstanceState,
  readinessBadgeSpec,
  runAgentAuthFlow,
  shouldShowAcpAuthPanel,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status";
