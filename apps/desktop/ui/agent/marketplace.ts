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
      ipcCommands.shellMarketplaceListCatalog(options?.forceRefresh ?? false),
    ),
);

export const refreshMarketplaceAgent = bindCommand(
  "refreshMarketplaceAgent",
  (agentId) =>
    unwrapCommand(() => ipcCommands.shellMarketplaceRefreshAgent(agentId)),
);

export const getMarketplaceCommandGuidance = bindCommand(
  "getMarketplaceCommandGuidance",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.shellMarketplaceGetCommandGuidance(
        params.agentId,
        params.action,
      ),
    ),
);

export const authenticateAcpInstance = bindCommand(
  "authenticateAcpInstance",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.shellAcpAuthenticateInstance(
        params.instanceId,
        params.methodId,
      ),
    ),
);

export const prepareAcpTerminalAuth = bindCommand(
  "prepareAcpTerminalAuth",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.shellAcpPrepareTerminalAuth(
        params.instanceId,
        params.methodId,
      ),
    ),
);
