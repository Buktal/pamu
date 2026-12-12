/**
 * Agent Marketplace, official-channel CLI command guidance, and ACP standard authentication
 * entry points bound to `desktopTransport`.
 */
import { desktopTransport } from "./desktop";

export const {
  listMarketplaceCatalog,
  refreshMarketplaceAgent,
  getMarketplaceCommandGuidance,
  authenticateAcpInstance,
  prepareAcpTerminalAuth,
} = desktopTransport;
