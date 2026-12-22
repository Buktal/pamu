/**
 * Workspace extensions, digest-anchored trust grants, and user-level external MCP commands
 * bound directly to the generated `tauri-specta` IPC bindings.
 */
import { commands as ipcCommands } from "@pamu/contracts";
import { unwrapCommand, unwrapVoidCommand } from "./bridge";
import { bindCommand } from "./transport";

export const listExternalMcpServers = bindCommand(
  "listExternalMcpServers",
  () => unwrapCommand(() => ipcCommands.shellListExternalMcpServers()),
);

export const createExternalMcpServer = bindCommand(
  "createExternalMcpServer",
  (input) =>
    unwrapCommand(() => ipcCommands.shellCreateExternalMcpServer(input)),
);

export const updateExternalMcpServer = bindCommand(
  "updateExternalMcpServer",
  (input) =>
    unwrapCommand(() => ipcCommands.shellUpdateExternalMcpServer(input)),
);

export const cloneExternalMcpServer = bindCommand(
  "cloneExternalMcpServer",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.shellCloneExternalMcpServer(
        params.serverId,
        params.newName ?? null,
      ),
    ),
);

export const deleteExternalMcpServer = bindCommand(
  "deleteExternalMcpServer",
  (serverId) =>
    unwrapVoidCommand(() => ipcCommands.shellDeleteExternalMcpServer(serverId)),
);

export const importNativeMcpServer = bindCommand(
  "importNativeMcpServer",
  (request) =>
    unwrapCommand(() => ipcCommands.shellImportNativeMcpServer(request)),
);

export const getWorkspaceExtensions = bindCommand(
  "getWorkspaceExtensions",
  (request = {}) =>
    unwrapCommand(() => ipcCommands.agentGetWorkspaceExtensions(request)),
);

export const grantWorkspaceExtensionTrust = bindCommand(
  "grantWorkspaceExtensionTrust",
  (request) =>
    unwrapCommand(() => ipcCommands.agentGrantWorkspaceExtensionTrust(request)),
);

export const revokeWorkspaceExtensionTrust = bindCommand(
  "revokeWorkspaceExtensionTrust",
  (request) =>
    unwrapVoidCommand(() =>
      ipcCommands.agentRevokeWorkspaceExtensionTrust(request),
    ),
);

export const setWorkspaceExtensionOverride = bindCommand(
  "setWorkspaceExtensionOverride",
  (request) =>
    unwrapCommand(() =>
      ipcCommands.agentSetWorkspaceExtensionOverride(request),
    ),
);

export const probeExternalMcp = bindCommand("probeExternalMcp", (request) =>
  unwrapCommand(() => ipcCommands.agentProbeExternalMcp(request)),
);
