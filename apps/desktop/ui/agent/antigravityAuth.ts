/**
 * Google Antigravity in-app OAuth login, cancellation, logout, and model refresh commands
 * bound directly to the generated `tauri-specta` IPC bindings.
 */
import {
  ANTIGRAVITY_AUTH_EVENT,
  commands as ipcCommands,
} from "@pamu/contracts";
import { listenEvent, unwrapCommand } from "./bridge";
import { bindCommand } from "./transport";

export const startAntigravityLogin = bindCommand(
  "startAntigravityLogin",
  (instanceId) =>
    unwrapCommand(() => ipcCommands.shellAntigravityStartLogin(instanceId)),
);

export const cancelAntigravityLogin = bindCommand(
  "cancelAntigravityLogin",
  (instanceId) =>
    unwrapCommand(() => ipcCommands.shellAntigravityCancelLogin(instanceId)),
);

export const logoutAntigravity = bindCommand(
  "logoutAntigravity",
  (instanceId) =>
    unwrapCommand(() => ipcCommands.shellAntigravityLogout(instanceId)),
);

export const refreshAntigravityModels = bindCommand(
  "refreshAntigravityModels",
  (params) =>
    unwrapCommand(() =>
      ipcCommands.shellAntigravityRefreshModels(
        params.instanceId,
        params.workspacePath,
      ),
    ),
);

export const subscribeAntigravityAuthEvents = bindCommand(
  "subscribeAntigravityAuthEvents",
  (onEvent) => listenEvent(ANTIGRAVITY_AUTH_EVENT, onEvent),
);
