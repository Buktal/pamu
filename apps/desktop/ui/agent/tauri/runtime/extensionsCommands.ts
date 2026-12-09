/**
 * Workspace extensions, digest-anchored trust grants/revocation, overrides, and external MCP
 * probe command shard of the Tauri desktop adapter.
 */
import type {
  McpProbeResult,
  WorkspaceExtensionOverride,
  WorkspaceExtensionsSnapshot,
  WorkspaceExtensionTrustRecord,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Workspace extension discovery, trust, override, and external MCP probe commands. */
export type RuntimeExtensionsCommands = Pick<
  AgentTransport,
  | "getWorkspaceExtensions"
  | "grantWorkspaceExtensionTrust"
  | "revokeWorkspaceExtensionTrust"
  | "setWorkspaceExtensionOverride"
  | "probeExternalMcp"
>;

// Creates the Runtime workspace extensions and external MCP probe command shard bound to `bridge`.
export function createRuntimeExtensionsCommands(
  bridge: TauriBridge,
): RuntimeExtensionsCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Returns a passive, secret-free snapshot of project rules, skills, external MCP servers, and diagnostics.
    getWorkspaceExtensions: (request = {}) =>
      invoke<WorkspaceExtensionsSnapshot>("agent_get_workspace_extensions", {
        request,
      }),
    // Grants single or batch digest-anchored trust normalized to the parent workspace ID.
    grantWorkspaceExtensionTrust: (request) =>
      invoke<WorkspaceExtensionTrustRecord[]>(
        "agent_grant_workspace_extension_trust",
        { request },
      ),
    // Revokes one extension trust grant or all trust grants for the parent workspace.
    revokeWorkspaceExtensionTrust: (request) =>
      invoke<void>("agent_revoke_workspace_extension_trust", { request }),
    // Persists a workspace-level enable/disable override for an external MCP or extension item.
    setWorkspaceExtensionOverride: (request) =>
      invoke<WorkspaceExtensionOverride>(
        "agent_set_workspace_extension_override",
        { request },
      ),
    // Explicitly probes an authorized and enabled external MCP server.
    probeExternalMcp: (request) =>
      invoke<McpProbeResult>("agent_probe_external_mcp", { request }),
  };
}
