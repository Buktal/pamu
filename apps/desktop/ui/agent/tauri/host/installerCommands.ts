/**
 * Installer command shard of the Tauri desktop adapter host side.
 * Maps the built-in provider one-click install and in-place upgrade plan, tasks, status, and progress
 * onto their Rust IPC commands and host event through the injectable `TauriBridge`.
 */
import {
  type InstallerSnapshot,
  type InstallPlan,
  type InstallTaskHandle,
  PROVIDER_INSTALL_PROGRESS_EVENT,
} from "@pamu/contracts";
import { isProviderInstallProgressEvent } from "../../eventGuards";
import type { ShellTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Built-in provider install and upgrade commands of the host seam. */
export type InstallerCommands = Pick<
  ShellTransport,
  | "inspectProviderInstallPlan"
  | "startProviderInstall"
  | "startProviderUpgrade"
  | "cancelProviderInstall"
  | "getProviderInstallStatus"
  | "subscribeProviderInstallProgress"
>;

// Creates the installer command shard bound to `bridge`.
export function createInstallerCommands(
  bridge: TauriBridge,
): InstallerCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Inspects local CLI detection, detected source, and recommended action for a built-in provider.
    inspectProviderInstallPlan: (params) =>
      invoke<InstallPlan>("inspect_provider_install_plan", {
        driver: params.driver,
        instanceId: params.instanceId ?? null,
      }),
    // Enqueues an official one-click install task on the global serial host queue.
    startProviderInstall: (params) =>
      invoke<InstallTaskHandle>("start_provider_install", {
        driver: params.driver,
        instanceId: params.instanceId ?? null,
      }),
    // Enqueues a high-confidence in-place upgrade task on the global serial host queue.
    startProviderUpgrade: (params) =>
      invoke<InstallTaskHandle>("start_provider_upgrade", {
        driver: params.driver,
        instanceId: params.instanceId ?? null,
      }),
    // Cancels a queued or active installer task by ID, terminating its process tree when active.
    cancelProviderInstall: (taskId) =>
      invoke<boolean>("cancel_provider_install", { taskId }),
    // Reads the current global installer queue snapshot and bounded 64 KiB log tail.
    getProviderInstallStatus: () =>
      invoke<InstallerSnapshot>("get_provider_install_status"),
    // Subscribes to throttled `pamu://provider-install-progress` events from the desktop host.
    subscribeProviderInstallProgress: (onEvent) =>
      listenGuarded(
        bridge,
        PROVIDER_INSTALL_PROGRESS_EVENT,
        isProviderInstallProgressEvent,
        onEvent,
      ),
  };
}
