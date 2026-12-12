/**
 * Google Antigravity in-app OAuth login, cancellation, logout, and model refresh commands
 * bound directly to the typed Tauri IPC bridge.
 */
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityLoginStartResult,
  type ProviderAuthStatus,
  type ProviderCatalogSnapshot,
} from "@pamu/contracts";
import { invokeCommand, listenEvent } from "./bridge";
import { bindCommand } from "./transport";

export const startAntigravityLogin = bindCommand(
  "startAntigravityLogin",
  (instanceId) =>
    invokeCommand<AntigravityLoginStartResult>("antigravity_start_login", {
      instanceId,
    }),
);

export const cancelAntigravityLogin = bindCommand(
  "cancelAntigravityLogin",
  (instanceId) =>
    invokeCommand<boolean>("antigravity_cancel_login", { instanceId }),
);

export const logoutAntigravity = bindCommand(
  "logoutAntigravity",
  (instanceId) =>
    invokeCommand<ProviderAuthStatus>("antigravity_logout", { instanceId }),
);

export const refreshAntigravityModels = bindCommand(
  "refreshAntigravityModels",
  (params) =>
    invokeCommand<ProviderCatalogSnapshot>("antigravity_refresh_models", {
      instanceId: params.instanceId,
      workspacePath: params.workspacePath,
    }),
);

export const subscribeAntigravityAuthEvents = bindCommand(
  "subscribeAntigravityAuthEvents",
  (onEvent) => listenEvent(ANTIGRAVITY_AUTH_EVENT, onEvent),
);
