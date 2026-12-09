/**
 * Public entry point for the Agent Marketplace domain (`store` / `detail` / `manage` views,
 * pre-execution install/upgrade/uninstall confirmation dialogs, 3-way ACP auth panel,
 * pure catalog filtering & action helpers, and bilingual copy).
 */
export {
  AcpAuthMethodsPanel,
  type AcpAuthMethodsPanelProps,
  buildEnvVarSecretUpdateInput,
  MarketplaceDetailView,
  type MarketplaceDetailViewProps,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
} from "./detail";
export {
  appendBoundedInstallerLog,
  canConfirmMarketplacePreview,
  MarketplaceActionConfirmBody,
  type MarketplaceActionConfirmBodyProps,
  MarketplaceActionConfirmDialog,
  type MarketplaceActionConfirmDialogProps,
  type MarketplaceActionDialogState,
  type MarketplacePostInstallOutcome,
  useMarketplaceAction,
} from "./dialogs";
export {
  MarketplaceManageView,
  MarketplacePage,
  type MarketplacePageProps,
} from "./MarketplacePage";
export {
  buildAgentMonogram,
  buildMarketplaceInstanceInput,
  computeMarketplaceFilterCounts,
  filterMarketplaceEntries,
  groupMarketplaceEntries,
  installSourceLabelKey,
  isAllowedMarketplaceIconUrl,
  isMarketplaceEntryInstalled,
  type MarketplaceCardPrimaryAction,
  type MarketplaceFilterKey,
  type MarketplaceVersionBadgeSpec,
  resolveConfiguredInstanceIds,
  resolveMarketplaceCardAction,
  versionBadgeSpec,
} from "./marketplaceModel";
export {
  AgentBrandIcon,
  type AgentBrandIconProps,
  MarketplaceCard,
  type MarketplaceCardProps,
  type MarketplaceStoreBanner,
  MarketplaceStoreView,
  type MarketplaceStoreViewProps,
} from "./store";
export {
  type AddAgentToPamuOutcome,
  MARKETPLACE_CATALOG_QUERY_KEY,
  useMarketplaceCatalog,
} from "./useMarketplaceCatalog";
