/**
 * Workspace extensions, enable/disable overrides, and user-level external MCP commands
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

export const importLocalSkill = bindCommand("importLocalSkill", (request) =>
  unwrapCommand(() => ipcCommands.agentImportLocalSkill(request)),
);

export const syncSkill = bindCommand("syncSkill", (request) =>
  unwrapCommand(() => ipcCommands.agentSyncSkill(request)),
);

export const uninstallSkill = bindCommand("uninstallSkill", (request) =>
  unwrapCommand(() => ipcCommands.agentUninstallSkill(request)),
);

export const searchRemoteSkills = bindCommand("searchRemoteSkills", (request) =>
  unwrapCommand(() => ipcCommands.agentSearchRemoteSkills(request)),
);

export const installRemoteSkill = bindCommand("installRemoteSkill", (request) =>
  unwrapCommand(() => ipcCommands.agentInstallRemoteSkill(request)),
);

export const startExternalMcpOAuthLogin = bindCommand(
  "startExternalMcpOAuthLogin",
  (serverId) =>
    unwrapCommand(() => ipcCommands.shellStartExternalMcpOauthLogin(serverId)),
);

export const cancelExternalMcpOAuthLogin = bindCommand(
  "cancelExternalMcpOAuthLogin",
  (serverId) =>
    unwrapCommand(() => ipcCommands.shellCancelExternalMcpOauthLogin(serverId)),
);

export const signOutExternalMcpOAuth = bindCommand(
  "signOutExternalMcpOAuth",
  (serverId) =>
    unwrapVoidCommand(() => ipcCommands.shellSignOutExternalMcpOauth(serverId)),
);
