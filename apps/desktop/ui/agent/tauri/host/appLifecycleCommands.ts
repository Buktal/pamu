/**
 * Application lifecycle command shard of the Tauri desktop adapter host side.
 * Maps startup recovery, main-window readiness, UI failure reports, and the exit barrier (unsaved
 * buffer sync, exit requests, and exit prompts/settling) onto their Rust IPC commands and host
 * events through the injectable `TauriBridge`.
 */
import {
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  type ReconciledTurn,
} from "@pamu/contracts";
import { isRuntimeExitSummary } from "../../eventGuards";
import type { ShellTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Startup recovery, main-window readiness, UI failure, and exit barrier commands of the host seam. */
export type AppLifecycleCommands = Pick<
  ShellTransport,
  | "getStartupRecovery"
  | "requestAppExit"
  | "cancelAppExit"
  | "confirmAppExit"
  | "syncUnsavedBuffers"
  | "subscribeExitPrompt"
  | "subscribeExitSettling"
  | "reportUiFailure"
  | "notifyMainWindowReady"
>;

// Creates the application lifecycle command shard bound to `bridge`.
export function createAppLifecycleCommands(
  bridge: TauriBridge,
): AppLifecycleCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Fetches turns reconciled from unfinished states to interrupted when this run opened SQLite.
    getStartupRecovery: () =>
      invoke<ReconciledTurn[]>("shell_startup_recovery"),
    // Routes an explicit quit command (such as Mod+Q) through the host exit barrier.
    requestAppExit: async () => {
      await invoke("shell_request_exit");
    },
    // Cancels an open exit confirmation prompt on the desktop host.
    cancelAppExit: async () => {
      await invoke("shell_cancel_exit");
    },
    // Confirms desktop exit and begins bounded 15-second settlement and child process reclamation.
    confirmAppExit: async () => {
      await invoke("shell_confirm_exit");
    },
    // Synchronizes the main window's bounded list of unsaved editor buffers into the host exit and update barriers.
    syncUnsavedBuffers: async (files) => {
      await invoke("shell_sync_unsaved_buffers", { files });
    },
    // Subscribes to host exit confirmation prompts carrying active turns and pending interactions.
    subscribeExitPrompt: (onPrompt) =>
      listenGuarded(bridge, EXIT_PROMPT_EVENT, isRuntimeExitSummary, onPrompt),
    // Subscribes to host exit-settling notifications so the UI locks controls during bounded shutdown.
    subscribeExitSettling: (onSettling) =>
      bridge.listen<unknown>(EXIT_SETTLING_EVENT, () => {
        onSettling();
      }),
    // Records one UI failure category on the desktop host and returns its failure identifier.
    reportUiFailure: (kind) => invoke<string>("report_ui_failure", { kind }),
    // Acknowledges the first React render to the desktop host.
    notifyMainWindowReady: async () => {
      await invoke("main_window_ready");
    },
  };
}
