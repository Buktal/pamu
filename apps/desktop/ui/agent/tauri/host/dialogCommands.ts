/**
 * Dialog command shard of the Tauri desktop adapter host side.
 * Maps the native executable, workspace directory, and attachment picker dialogs onto their
 * `shell_pick_*` Rust IPC commands through the injectable `TauriBridge`.
 */
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Native picker dialog commands of the host seam. */
export type DialogCommands = Pick<
  ShellTransport,
  "pickProviderExecutable" | "pickWorkspaceDirectory" | "pickAttachments"
>;

// Creates the dialog command shard bound to `bridge`.
export function createDialogCommands(bridge: TauriBridge): DialogCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Opens a native single-file dialog so the user can choose a local CLI executable.
    pickProviderExecutable: () =>
      invoke<string | null>("shell_pick_provider_executable"),
    // Opens a native folder dialog so the user can select or relocate a local workspace directory.
    pickWorkspaceDirectory: () =>
      invoke<string | null>("shell_pick_workspace_directory"),
    // Opens a native multi-file dialog so the user can pick one or more files to attach to a turn.
    pickAttachments: () => invoke<string[]>("shell_pick_attachments"),
  };
}
