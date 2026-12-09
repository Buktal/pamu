/**
 * Agent Marketplace and ACP standard authentication entry points bound to `desktopTransport`.
 */
import { desktopTransport } from "./desktop";

export const {
  listMarketplaceCatalog,
  refreshMarketplaceAgent,
  previewMarketplaceAction,
  startMarketplaceInstall,
  startMarketplaceUpgrade,
  startMarketplaceUninstall,
  authenticateAcpInstance,
  prepareAcpTerminalAuth,
} = desktopTransport;
