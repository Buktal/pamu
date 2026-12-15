/**
 * Workspace extensions, digest-anchored trust grants, and user-level external MCP commands
 * bound directly to the typed Tauri IPC bridge.
 */
import type {
  ExternalMcpServerConfig,
  ImportNativeMcpServerResult,
  McpProbeResult,
  WorkspaceExtensionOverride,
  WorkspaceExtensionsSnapshot,
  WorkspaceExtensionTrustRecord,
} from "@pamu/contracts";
import { invokeCommand } from "./bridge";
import { bindCommand } from "./transport";

export const listExternalMcpServers = bindCommand(
  "listExternalMcpServers",
  () =>
    invokeCommand<ExternalMcpServerConfig[]>("shell_list_external_mcp_servers"),
);

export const createExternalMcpServer = bindCommand(
  "createExternalMcpServer",
  (input) =>
    invokeCommand<ExternalMcpServerConfig>("shell_create_external_mcp_server", {
      input,
    }),
);

export const updateExternalMcpServer = bindCommand(
  "updateExternalMcpServer",
  (input) =>
    invokeCommand<ExternalMcpServerConfig>("shell_update_external_mcp_server", {
      input,
    }),
);

export const cloneExternalMcpServer = bindCommand(
  "cloneExternalMcpServer",
  (params) =>
    invokeCommand<ExternalMcpServerConfig>("shell_clone_external_mcp_server", {
      serverId: params.serverId,
      newName: params.newName ?? null,
    }),
);

export const deleteExternalMcpServer = bindCommand(
  "deleteExternalMcpServer",
  (serverId) =>
    invokeCommand<void>("shell_delete_external_mcp_server", { serverId }),
);

export const importNativeMcpServer = bindCommand(
  "importNativeMcpServer",
  (request) =>
    invokeCommand<ImportNativeMcpServerResult>(
      "shell_import_native_mcp_server",
      { request },
    ),
);

export const getWorkspaceExtensions = bindCommand(
  "getWorkspaceExtensions",
  (request = {}) =>
    invokeCommand<WorkspaceExtensionsSnapshot>(
      "agent_get_workspace_extensions",
      { request },
    ),
);

export const grantWorkspaceExtensionTrust = bindCommand(
  "grantWorkspaceExtensionTrust",
  (request) =>
    invokeCommand<WorkspaceExtensionTrustRecord[]>(
      "agent_grant_workspace_extension_trust",
      { request },
    ),
);

export const revokeWorkspaceExtensionTrust = bindCommand(
  "revokeWorkspaceExtensionTrust",
  (request) =>
    invokeCommand<void>("agent_revoke_workspace_extension_trust", { request }),
);

export const setWorkspaceExtensionOverride = bindCommand(
  "setWorkspaceExtensionOverride",
  (request) =>
    invokeCommand<WorkspaceExtensionOverride>(
      "agent_set_workspace_extension_override",
      { request },
    ),
);

export const probeExternalMcp = bindCommand("probeExternalMcp", (request) =>
  invokeCommand<McpProbeResult>("agent_probe_external_mcp", { request }),
);
