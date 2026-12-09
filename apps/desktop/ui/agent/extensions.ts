/**
 * Workspace extensions, digest-anchored trust grants, and user-level external MCP entry points
 * bound to `desktopTransport`.
 */
import { desktopTransport } from "./desktop";

export const {
  listExternalMcpServers,
  createExternalMcpServer,
  updateExternalMcpServer,
  cloneExternalMcpServer,
  deleteExternalMcpServer,
  getWorkspaceExtensions,
  grantWorkspaceExtensionTrust,
  revokeWorkspaceExtensionTrust,
  setWorkspaceExtensionOverride,
  probeExternalMcp,
} = desktopTransport;
