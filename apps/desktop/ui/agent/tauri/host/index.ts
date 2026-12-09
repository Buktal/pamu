/**
 * Desktop host command shard composer of the Tauri desktop adapter.
 * Assembles the per-responsibility desktop host command shards into one `ShellTransport` bound to the
 * same injectable `TauriBridge`, so each host capability keeps its command names and payload shapes in
 * exactly one module while the UI binds a single adapter.
 */
import type { ShellTransport } from "../../transport";
import type { TauriBridge } from "../bridge";
import { createAppLifecycleCommands } from "./appLifecycleCommands";
import { createAuthCommands } from "./authCommands";
import { createDataRecoveryCommands } from "./dataRecoveryCommands";
import { createDialogCommands } from "./dialogCommands";
import { createHostExtensionsCommands } from "./extensionsCommands";
import { createHostSystemCommands } from "./hostSystemCommands";
import { createInstallerCommands } from "./installerCommands";
import { createMarketplaceCommands } from "./marketplaceCommands";
import { createSettingsCommands } from "./settingsCommands";
import { createUpdaterCommands } from "./updaterCommands";
import { createWindowCommands } from "./windowCommands";

// Composes every desktop host command shard into one `ShellTransport` bound to `bridge`.
export function createShellCommands(bridge: TauriBridge): ShellTransport {
  return {
    ...createSettingsCommands(bridge),
    ...createHostExtensionsCommands(bridge),
    ...createAuthCommands(bridge),
    ...createInstallerCommands(bridge),
    ...createMarketplaceCommands(bridge),
    ...createUpdaterCommands(bridge),
    ...createDialogCommands(bridge),
    ...createWindowCommands(bridge),
    ...createHostSystemCommands(bridge),
    ...createAppLifecycleCommands(bridge),
    ...createDataRecoveryCommands(bridge),
  };
}
