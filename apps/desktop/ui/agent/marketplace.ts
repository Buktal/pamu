/**
 * Agent Marketplace, official-channel CLI command guidance, and ACP standard authentication
 * commands bound directly to the generated `tauri-specta` IPC bindings.
 */
import { commands as ipcCommands } from "@pamu/contracts";
import { unwrapCommand } from "./bridge";
import { bindCommand } from "./transport";

export const listMarketplaceCatalog = bindCommand(
  "listMarketplaceCatalog",
  (options) =>
    unwrapCommand(() =>
      ipcCommands.marketplaceListCatalog(options?.forceRefresh ?? false),
    ),
);

export const refreshMarketplaceAgent = bindCommand(
  "refreshMarketplaceAgent",
  (agentId) =>
    unwrapCommand(() => ipcCommands.marketplaceRefreshAgent(agentId)),
);

export const getMarketplaceCommandGuidance = bindCommand(
  "getMarketplaceCommandGuidance",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.marketplaceGetCommandGuidance(params.agentId, params.action),
    ),
);

export const authenticateAcpInstance = bindCommand(
  "authenticateAcpInstance",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.acpAuthenticateInstance(params.instanceId, params.methodId),
    ),
);

export const prepareAcpTerminalAuth = bindCommand(
  "prepareAcpTerminalAuth",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.acpPrepareTerminalAuth(params.instanceId, params.methodId),
    ),
);
