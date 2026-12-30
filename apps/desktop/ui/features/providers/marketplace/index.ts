/**
 * Public entry point for the Agent Marketplace sub-module (`store` / `detail` / `manage` views,
 * read-only official-channel command guidance dialogs, pure catalog filtering & action helpers,
 * and bilingual copy).
 */

export { MarketplaceCommandDialogBody } from "./MarketplaceCommandDialog";
export { MarketplaceDetailView } from "./MarketplaceDetailView";
export {
  MarketplaceManageView,
  MarketplacePage,
} from "./MarketplacePage";
export { MarketplaceStoreView } from "./MarketplaceStoreView";
export {
  buildAgentMonogram,
  buildMarketplaceInstanceInput,
  computeMarketplaceFilterCounts,
  filterMarketplaceEntries,
  groupMarketplaceEntries,
  isAllowedMarketplaceIconUrl,
  isMarketplaceWebsiteOnlyInstall,
  resolveConfiguredInstanceIds,
  resolveMarketplaceCardAction,
} from "./marketplaceModel";
