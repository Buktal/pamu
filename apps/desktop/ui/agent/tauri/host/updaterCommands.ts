/**
 * Updater command shard of the Tauri desktop adapter host side.
 * Maps the desktop auto-update state, check, download, install-and-restart, and state transitions
 * onto their `shell_*` Rust IPC commands and host event through the injectable `TauriBridge`.
 */
import {
  type DesktopUpdateInstallOutcome,
  type DesktopUpdateState,
  UPDATER_STATE_EVENT,
} from "@pamu/contracts";
import { isDesktopUpdateState } from "../../eventGuards";
import type { ShellTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Desktop auto-update commands of the host seam. */
export type UpdaterCommands = Pick<
  ShellTransport,
  | "getUpdateState"
  | "checkForUpdates"
  | "downloadUpdate"
  | "installUpdateAndRestart"
  | "subscribeUpdateState"
>;

// Creates the updater command shard bound to `bridge`.
export function createUpdaterCommands(bridge: TauriBridge): UpdaterCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Reads the current host-owned desktop auto-updater state snapshot.
    getUpdateState: () => invoke<DesktopUpdateState>("shell_get_update_state"),
    // Checks the configured update manifest endpoint for a newer signed Pamu release.
    checkForUpdates: () =>
      invoke<DesktopUpdateState>("shell_check_for_updates"),
    // Downloads the discovered update artifact and verifies its Ed25519 signature before marking it ready.
    downloadUpdate: () => invoke<DesktopUpdateState>("shell_download_update"),
    // Runs safe-exit confirmation/settlement and launches installation of a verified desktop update.
    installUpdateAndRestart: (options) =>
      invoke<DesktopUpdateInstallOutcome>("shell_install_update_and_restart", {
        confirmed: options?.confirmed ?? false,
      }),
    // Subscribes to live desktop auto-updater state transitions and streaming download progress snapshots.
    subscribeUpdateState: (onState) =>
      listenGuarded(bridge, UPDATER_STATE_EVENT, isDesktopUpdateState, onState),
  };
}
