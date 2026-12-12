/**
 * Agent Marketplace, official-channel CLI command guidance, and standard ACP authentication
 * command shard of the Tauri desktop adapter.
 */
import type {
  AcpAuthenticateResult,
  AcpTerminalAuthCommand,
  CliCommandGuidance,
  MarketplaceAgentEntry,
  MarketplaceCatalogSnapshot,
} from "@pamu/contracts";
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Agent Marketplace and ACP authentication commands of the desktop host seam. */
export type MarketplaceCommands = Pick<
  ShellTransport,
  | "listMarketplaceCatalog"
  | "refreshMarketplaceAgent"
  | "getMarketplaceCommandGuidance"
  | "authenticateAcpInstance"
  | "prepareAcpTerminalAuth"
>;

// Creates the Agent Marketplace and ACP authentication command shard bound to `bridge`.
export function createMarketplaceCommands(
  bridge: TauriBridge,
): MarketplaceCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Loads the unified Agent Marketplace catalog (5 built-ins + validated ACP Registry with offline cache).
    listMarketplaceCatalog: (options) =>
      invoke<MarketplaceCatalogSnapshot>("marketplace_list_catalog", {
        forceRefresh: options?.forceRefresh ?? false,
      }),
    // Refreshes local discovery and version comparison for a single agent.
    refreshMarketplaceAgent: (agentId) =>
      invoke<MarketplaceAgentEntry>("marketplace_refresh_agent", { agentId }),
    // Fetches read-only official-channel CLI command guidance for copying or running in Pamu's terminal.
    getMarketplaceCommandGuidance: (params) =>
      invoke<CliCommandGuidance>("marketplace_get_command_guidance", {
        agentId: params.agentId,
        action: params.action,
      }),
    // Runs standard ACP protocol-level `authenticate(methodId)` for one configured ACP instance.
    authenticateAcpInstance: (params) =>
      invoke<AcpAuthenticateResult>("acp_authenticate_instance", {
        instanceId: params.instanceId,
        methodId: params.methodId,
      }),
    // Produces a controlled read-only terminal command for ACP interactive terminal authentication.
    prepareAcpTerminalAuth: (params) =>
      invoke<AcpTerminalAuthCommand>("acp_prepare_terminal_auth", {
        instanceId: params.instanceId,
        methodId: params.methodId,
      }),
  };
}
