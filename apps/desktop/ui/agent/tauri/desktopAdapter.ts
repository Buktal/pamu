/**
 * Single Tauri desktop adapter: the only production implementation of `DesktopTransport`.
 * Composes the Runtime and desktop host command shard groups over one injectable `TauriBridge` so the
 * UI binds exactly one adapter instance while each command family still evolves in its own module.
 */
import type { DesktopTransport } from "../transport";
import { defaultTauriBridge, type TauriBridge } from "./bridge";
import { createShellCommands } from "./host";
import { createAgentCommands } from "./runtime";

// Creates the single desktop adapter bound to `bridge` (defaults to the live Tauri WebView bridge).
export function createTauriDesktopAdapter(
  bridge: TauriBridge = defaultTauriBridge,
): DesktopTransport {
  return {
    ...createAgentCommands(bridge),
    ...createShellCommands(bridge),
  };
}

/** Singleton production Tauri desktop adapter bound once as the `ui/agent/` backend entry body. */
export const tauriDesktopAdapter: DesktopTransport =
  createTauriDesktopAdapter();
