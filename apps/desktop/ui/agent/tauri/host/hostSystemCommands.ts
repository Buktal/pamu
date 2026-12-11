/**
 * Host system command shard of the Tauri desktop adapter host side.
 * Maps host information, the OS hand-off for documentation links, external URLs, workspace paths,
 * and the log directory, plus direct streaming diagnostic bundle export onto their Rust IPC
 * commands through the injectable `TauriBridge`.
 */
import type { DiagnosticBundleExportResult, HostInfo } from "@pamu/contracts";
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Host information, OS hand-off, and diagnostic bundle commands of the host seam. */
export type HostSystemCommands = Pick<
  ShellTransport,
  | "openProviderDocs"
  | "openExternalUrl"
  | "openWorkspacePath"
  | "revealWorkspacePath"
  | "getHostInfo"
  | "openLocalLogDir"
  | "exportDiagnosticBundle"
>;

// Creates the host system command shard bound to `bridge`.
export function createHostSystemCommands(
  bridge: TauriBridge,
): HostSystemCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Opens an allowlisted official provider documentation page in the system browser.
    openProviderDocs: async (providerId) => {
      await invoke("shell_open_provider_docs", { providerId });
    },
    // Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
    openExternalUrl: async (url) => {
      await invoke("shell_open_external_url", { url });
    },
    // Opens a file or directory inside a validated execution root with the OS default application.
    openWorkspacePath: async (params) => {
      await invoke("shell_open_workspace_path", {
        workspaceId: params.workspaceId,
        relativePath: params.relativePath,
        worktreePath: params.worktreePath ?? null,
      });
    },
    // Reveals a file or directory inside a validated execution root in the OS file manager.
    revealWorkspacePath: async (params) => {
      await invoke("shell_reveal_workspace_path", {
        workspaceId: params.workspaceId,
        relativePath: params.relativePath,
        worktreePath: params.worktreePath ?? null,
      });
    },
    // Fetches application version, host OS platform, and writable log directory.
    getHostInfo: () => invoke<HostInfo>("shell_host_info"),
    // Opens the host-owned diagnostic log directory in the system file manager.
    openLocalLogDir: async () => {
      await invoke("shell_open_log_dir");
    },
    // Opens a native save dialog on the host, streams the redacted diagnostic `.zip` offline, and reveals it.
    exportDiagnosticBundle: () =>
      invoke<DiagnosticBundleExportResult>("shell_export_diagnostic_bundle"),
  };
}
