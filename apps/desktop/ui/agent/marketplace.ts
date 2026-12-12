/**
 * Agent Marketplace, official-channel CLI command guidance, and ACP standard authentication
 * commands bound directly to the typed Tauri IPC bridge.
 */
import type {
  AcpAuthenticateResult,
  AcpTerminalAuthCommand,
  CliCommandGuidance,
  MarketplaceAgentEntry,
  MarketplaceCatalogSnapshot,
} from "@pamu/contracts";
import { invokeCommand } from "./bridge";
import { bindCommand } from "./transport";

export const listMarketplaceCatalog = bindCommand(
  "listMarketplaceCatalog",
  (options) =>
    invokeCommand<MarketplaceCatalogSnapshot>("marketplace_list_catalog", {
      forceRefresh: options?.forceRefresh ?? false,
    }),
);

export const refreshMarketplaceAgent = bindCommand(
  "refreshMarketplaceAgent",
  (agentId) =>
    invokeCommand<MarketplaceAgentEntry>("marketplace_refresh_agent", {
      agentId,
    }),
);

export const getMarketplaceCommandGuidance = bindCommand(
  "getMarketplaceCommandGuidance",
  (params) =>
    invokeCommand<CliCommandGuidance>("marketplace_get_command_guidance", {
      agentId: params.agentId,
      action: params.action,
    }),
);

export const authenticateAcpInstance = bindCommand(
  "authenticateAcpInstance",
  (params) =>
    invokeCommand<AcpAuthenticateResult>("acp_authenticate_instance", {
      instanceId: params.instanceId,
      methodId: params.methodId,
    }),
);

export const prepareAcpTerminalAuth = bindCommand(
  "prepareAcpTerminalAuth",
  (params) =>
    invokeCommand<AcpTerminalAuthCommand>("acp_prepare_terminal_auth", {
      instanceId: params.instanceId,
      methodId: params.methodId,
    }),
);
