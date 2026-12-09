/**
 * Single Tauri desktop adapter: the only production implementation of `DesktopTransport`.
 * Composes the Runtime and desktop host command shard groups over one injectable `TauriBridge` so the
 * UI binds exactly one adapter instance while each command family still evolves in its own module.
 */
import type { DesktopTransport } from "../transport";
import { defaultTauriBridge, type TauriBridge } from "./bridge";
import { createShellCommands } from "./host";
import { createAgentCommands, type TerminalAckTimerDriver } from "./runtime";

/** Optional configuration for `createTauriDesktopAdapter` (deterministic ack timers in tests). */
export interface TauriDesktopAdapterOptions {
  ackTimers?: TerminalAckTimerDriver;
}

// Creates the single desktop adapter bound to `bridge` (defaults to the live Tauri WebView bridge).
export function createTauriDesktopAdapter(
  bridge: TauriBridge = defaultTauriBridge,
  options: TauriDesktopAdapterOptions = {},
): DesktopTransport {
  return {
    ...createAgentCommands(bridge, { ackTimers: options.ackTimers }),
    ...createShellCommands(bridge),
  };
}

/** Singleton production Tauri desktop adapter bound once as the `ui/agent/` backend entry body. */
export const tauriDesktopAdapter: DesktopTransport =
  createTauriDesktopAdapter();
