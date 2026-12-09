/**
 * Provider command shard of the Tauri desktop adapter Runtime side.
 * Maps provider probing and model / slash-command catalog lookups onto their `agent_*` Rust IPC
 * commands through the injectable `TauriBridge`.
 */
import type {
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderStatus,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Provider probing and model catalog commands of the Runtime `AgentTransport` seam. */
export type ProviderCommands = Pick<
  AgentTransport,
  | "listProviders"
  | "probeProvider"
  | "probeProviderInstance"
  | "listProviderCatalog"
  | "listInstanceCatalog"
>;

// Creates the provider command shard bound to `bridge`.
export function createProviderCommands(bridge: TauriBridge): ProviderCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Lists all registered runtime providers and their authoritative capability declarations.
    listProviders: () => invoke<ProviderDescription[]>("agent_providers"),
    // Probes a provider's CLI executable availability, version, and account login status.
    probeProvider: (settings) =>
      invoke<ProviderStatus>("agent_probe", { settings }),
    // Probes one configured provider instance by ID, hydrating secrets and data_dir strictly server-side.
    probeProviderInstance: (instanceId) =>
      invoke<ProviderStatus>("agent_probe_instance", { instanceId }),
    // Fetches the cached or freshly probed model and native slash-command catalog for one provider + workspace.
    listProviderCatalog: (params) =>
      invoke<ProviderCatalogSnapshot>("agent_list_provider_catalog", {
        settings: params.settings,
        workspacePath: params.workspacePath,
        forceRefresh: params.forceRefresh ?? false,
      }),
    // Fetches the cached or freshly probed model and native slash-command catalog for one configured instance ID + workspace.
    listInstanceCatalog: (params) =>
      invoke<ProviderCatalogSnapshot>("agent_list_instance_catalog", {
        instanceId: params.instanceId,
        workspacePath: params.workspacePath,
        forceRefresh: params.forceRefresh ?? false,
      }),
  };
}
