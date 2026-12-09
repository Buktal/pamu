/**
 * Settings command shard of the Tauri desktop adapter host side.
 * Maps desktop settings, the terminal shell preference, and provider instance configuration onto
 * their `shell_*` Rust IPC commands through the injectable `TauriBridge`.
 */
import type {
  DesktopSettings,
  ManagedWorktreeRootsInfo,
  ProviderInstanceConfig,
  TerminalShellInfo,
} from "@pamu/contracts";
import type { ShellTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Desktop settings, terminal shell, managed worktree root, and provider instance commands of the host seam. */
export type SettingsCommands = Pick<
  ShellTransport,
  | "getDesktopSettings"
  | "updateDesktopSettings"
  | "getTerminalShellInfo"
  | "pickTerminalShell"
  | "getWorktreesDirectoryInfo"
  | "pickWorktreesDirectory"
  | "listProviderInstances"
  | "createProviderInstance"
  | "updateProviderInstance"
  | "deleteProviderInstance"
  | "setDefaultProviderInstance"
>;

// Creates the settings command shard bound to `bridge`.
export function createSettingsCommands(bridge: TauriBridge): SettingsCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Reads the current persisted desktop settings from the desktop host.
    getDesktopSettings: () => invoke<DesktopSettings>("shell_get_settings"),
    // Persists a validated settings patch atomically via the desktop host.
    updateDesktopSettings: (patch) =>
      invoke<DesktopSettings>("shell_update_settings", { patch }),
    // Queries resolved default terminal shell precedence info (PAMU_TERMINAL_SHELL > terminalShell > auto-detect).
    getTerminalShellInfo: () =>
      invoke<TerminalShellInfo>("shell_get_terminal_shell_info"),
    // Opens a native single-file dialog so the user can choose a custom terminal shell executable.
    pickTerminalShell: () => invoke<string | null>("shell_pick_terminal_shell"),
    // Queries resolved managed worktree root directories (default, configured, effective, and history).
    getWorktreesDirectoryInfo: () =>
      invoke<ManagedWorktreeRootsInfo>("shell_get_worktrees_directory_info"),
    // Opens a native folder dialog so the user can choose a custom managed worktree root directory.
    pickWorktreesDirectory: () =>
      invoke<string | null>("shell_pick_worktrees_directory"),
    // Lists all configured secret-free provider instances persisted by the desktop host.
    listProviderInstances: () =>
      invoke<ProviderInstanceConfig[]>("shell_list_provider_instances"),
    // Creates a new named provider instance, persisting sensitive fields exclusively in the host secret store.
    createProviderInstance: (input) =>
      invoke<ProviderInstanceConfig>("shell_create_provider_instance", {
        input,
      }),
    // Updates an existing provider instance with 3-state secret patch handling (keep/set/clear).
    updateProviderInstance: (input) =>
      invoke<ProviderInstanceConfig>("shell_update_provider_instance", {
        input,
      }),
    // Deletes a custom provider instance and removes all owned host secret files.
    deleteProviderInstance: async (instanceId) => {
      await invoke("shell_delete_provider_instance", { instanceId });
    },
    // Sets or clears the default active provider instance identifier in desktop settings.
    setDefaultProviderInstance: (instanceId) =>
      invoke<DesktopSettings>("shell_set_default_provider_instance", {
        instanceId,
      }),
  };
}
