/**
 * Public entry point for the Agent Marketplace sub-module (`store` / `detail` / `manage` views,
 * read-only official-channel command guidance dialogs, 3-way ACP auth panel,
 * pure catalog filtering & action helpers, and bilingual copy).
 */
export {
  AcpAuthMethodsPanel,
  type AcpAuthMethodsPanelProps,
  buildEnvVarSecretUpdateInput,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
} from "./AcpAuthMethodsPanel";
export {
  AgentBrandIcon,
  type AgentBrandIconProps,
} from "./AgentBrandIcon";
export {
  MarketplaceCard,
  type MarketplaceCardProps,
} from "./MarketplaceCard";
export {
  MarketplaceCommandDialog,
  MarketplaceCommandDialogBody,
  type MarketplaceCommandDialogProps,
} from "./MarketplaceCommandDialog";
export {
  MarketplaceDetailView,
  type MarketplaceDetailViewProps,
} from "./MarketplaceDetailView";
export {
  MarketplaceManageView,
  MarketplacePage,
  type MarketplacePageProps,
} from "./MarketplacePage";
export {
  type MarketplaceStoreBanner,
  MarketplaceStoreView,
  type MarketplaceStoreViewProps,
} from "./MarketplaceStoreView";
export {
  buildAgentMonogram,
  buildMarketplaceInstanceInput,
  computeMarketplaceFilterCounts,
  filterMarketplaceEntries,
  groupMarketplaceEntries,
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
  type AddAgentToPamuOutcome,
  MARKETPLACE_CATALOG_QUERY_KEY,
  useMarketplaceCatalog,
} from "./useMarketplaceCatalog";
