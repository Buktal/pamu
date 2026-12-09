/**
 * User-level external MCP server CRUD command shard of the Tauri desktop adapter.
 * Maps listing, creation, update, cloning, and deletion onto Rust desktop host IPC commands.
 */
import type { ExternalMcpServerConfig } from "@pamu/contracts";
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** User-level external MCP CRUD commands of the desktop host seam. */
export type HostExtensionsCommands = Pick<
  ShellTransport,
  | "listExternalMcpServers"
  | "createExternalMcpServer"
  | "updateExternalMcpServer"
  | "cloneExternalMcpServer"
  | "deleteExternalMcpServer"
>;

// Creates the user-level external MCP CRUD command shard bound to `bridge`.
export function createHostExtensionsCommands(
  bridge: TauriBridge,
): HostExtensionsCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Lists all secret-free persisted user-level external MCP server definitions.
    listExternalMcpServers: () =>
      invoke<ExternalMcpServerConfig[]>("shell_list_external_mcp_servers"),
    // Creates a user-level external MCP server, storing sensitive values in InstanceSecretStore.
    createExternalMcpServer: (input) =>
      invoke<ExternalMcpServerConfig>("shell_create_external_mcp_server", {
        input,
      }),
    // Updates an existing user-level external MCP server with 3-state secret patch semantics.
    updateExternalMcpServer: (input) =>
      invoke<ExternalMcpServerConfig>("shell_update_external_mcp_server", {
        input,
      }),
    // Clones an existing user-level external MCP server with fresh 1:1 secret copies.
    cloneExternalMcpServer: (params) =>
      invoke<ExternalMcpServerConfig>("shell_clone_external_mcp_server", {
        serverId: params.serverId,
        newName: params.newName ?? null,
      }),
    // Deletes a user-level external MCP server and cleans up all owned secret files.
    deleteExternalMcpServer: (serverId) =>
      invoke<void>("shell_delete_external_mcp_server", { serverId }),
  };
}
