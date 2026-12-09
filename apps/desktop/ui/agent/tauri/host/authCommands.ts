/**
 * Authentication command shard of the Tauri desktop adapter host side.
 * Maps the Antigravity in-app OAuth login, logout, and model refresh plus the provider credential
 * change notifications onto their Rust IPC commands and host events through the injectable
 * `TauriBridge`.
 */
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityLoginStartResult,
  PROVIDER_AUTH_CHANGED_EVENT,
  type ProviderAuthStatus,
  type ProviderCatalogSnapshot,
} from "@pamu/contracts";
import {
  isAntigravityAuthEvent,
  isProviderAuthChangedEvent,
} from "../../eventGuards";
import type { ShellTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Antigravity OAuth and provider credential change commands of the host seam. */
export type AuthCommands = Pick<
  ShellTransport,
  | "startAntigravityLogin"
  | "cancelAntigravityLogin"
  | "logoutAntigravity"
  | "refreshAntigravityModels"
  | "subscribeAntigravityAuthEvents"
  | "subscribeProviderAuthChanged"
>;

// Creates the authentication command shard bound to `bridge`.
export function createAuthCommands(bridge: TauriBridge): AuthCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Starts an in-app Google OAuth login flow for one configured Antigravity instance.
    startAntigravityLogin: (instanceId) =>
      invoke<AntigravityLoginStartResult>("antigravity_start_login", {
        instanceId,
      }),
    // Cancels an active in-app Antigravity OAuth login flow and terminates its child process tree.
    cancelAntigravityLogin: (instanceId) =>
      invoke<boolean>("antigravity_cancel_login", { instanceId }),
    // Logs out an Antigravity instance, removing its isolated OAuth credentials and invalidating caches.
    logoutAntigravity: (instanceId) =>
      invoke<ProviderAuthStatus>("antigravity_logout", { instanceId }),
    // Forces a fresh per-model thought-level catalog probe for one Antigravity instance + workspace.
    refreshAntigravityModels: (params) =>
      invoke<ProviderCatalogSnapshot>("antigravity_refresh_models", {
        instanceId: params.instanceId,
        workspacePath: params.workspacePath,
      }),
    // Subscribes to live Antigravity OAuth login URL, hint, completion, cancel, and error events.
    subscribeAntigravityAuthEvents: (onEvent) =>
      listenGuarded(
        bridge,
        ANTIGRAVITY_AUTH_EVENT,
        isAntigravityAuthEvent,
        onEvent,
      ),
    // Subscribes to external provider credential change notifications (e.g. Codex `auth.json` watcher).
    subscribeProviderAuthChanged: (onEvent) =>
      listenGuarded(
        bridge,
        PROVIDER_AUTH_CHANGED_EVENT,
        isProviderAuthChangedEvent,
        onEvent,
      ),
  };
}
