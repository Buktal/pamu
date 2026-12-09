/**
 * Agent Marketplace and standard ACP authentication command shard of the Tauri desktop adapter.
 * Maps catalog loading, per-agent refresh, pre-execution action previews, serial install/upgrade/
 * uninstall scheduling, and ACP agent/terminal authentication onto Rust IPC commands.
 */
import type {
  AcpAuthenticateResult,
  AcpTerminalAuthCommand,
  InstallExecutionPreview,
  InstallTaskHandle,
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
  | "previewMarketplaceAction"
  | "startMarketplaceInstall"
  | "startMarketplaceUpgrade"
  | "startMarketplaceUninstall"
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
    // Refreshes local discovery, version comparison, and conflict detection for a single agent.
    refreshMarketplaceAgent: (agentId) =>
      invoke<MarketplaceAgentEntry>("marketplace_refresh_agent", { agentId }),
    // Builds a read-only pre-execution preview with command, channel, prerequisites, or manual guidance.
    previewMarketplaceAction: (params) =>
      invoke<InstallExecutionPreview>("marketplace_preview_action", {
        agentId: params.agentId,
        action: params.action,
        instanceId: params.instanceId ?? null,
      }),
    // Enqueues a marketplace install task on the global serial host queue.
    startMarketplaceInstall: (params) =>
      invoke<InstallTaskHandle>("marketplace_start_install", {
        agentId: params.agentId,
        instanceId: params.instanceId ?? null,
      }),
    // Enqueues a high-confidence in-place upgrade task on the global serial host queue.
    startMarketplaceUpgrade: (params) =>
      invoke<InstallTaskHandle>("marketplace_start_upgrade", {
        agentId: params.agentId,
        instanceId: params.instanceId ?? null,
      }),
    // Enqueues a secondary-confirmed safe CLI uninstall task on the global serial host queue.
    startMarketplaceUninstall: (params) =>
      invoke<InstallTaskHandle>("marketplace_start_uninstall", {
        agentId: params.agentId,
        instanceId: params.instanceId ?? null,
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
