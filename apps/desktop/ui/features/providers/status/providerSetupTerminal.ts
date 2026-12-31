/**
 * Pure helpers mapping built-in provider guidance and login commands to workspace-free
 * setup terminal modal requests without coupling `features/providers` to `features/terminal`.
 */
import type {
  BuiltinProvider,
  CliCommandGuidance,
  ProviderKind,
  SetupTerminalAction,
} from "@pamu/contracts";
import { isBuiltinProviderId } from "@/lib/providerDescriptors";
import { type SetupTerminalRequest, useSetupTerminalStore } from "@/state";
import type { ProviderInstanceState } from "./useProviderInstances";

function toSetupGuidanceAction(
  action: CliCommandGuidance["action"],
): SetupTerminalAction | null {
  if (action === "install" || action === "upgrade") {
    return action;
  }
  return null;
}

// Builds a workspace-free setup terminal request for any built-in provider install/upgrade command.
export function buildBuiltinSetupTerminalRequest(params: {
  providerKind: ProviderKind;
  providerName: string;
  action: CliCommandGuidance["action"];
  command: string | null | undefined;
  hostActionsAvailable: boolean;
  onExitRecheck: () => unknown;
}): SetupTerminalRequest | null {
  const {
    providerKind,
    providerName,
    action,
    command,
    hostActionsAvailable,
    onExitRecheck,
  } = params;
  if (!hostActionsAvailable || !command) return null;
  if (!isBuiltinProviderId(providerKind)) return null;
  const setupAction = toSetupGuidanceAction(action);
  if (!setupAction) return null;
  return {
    provider: providerKind as BuiltinProvider,
    action: setupAction,
    providerName,
    command,
    label: `${providerName} (${setupAction})`,
    onExitRecheck,
  };
}

// Builds a setup terminal request for a built-in provider's official install or upgrade command.
export function buildGuidanceSetupRequest(params: {
  active: ProviderInstanceState;
  guidance: CliCommandGuidance | null;
  providerName: string;
  hostActionsAvailable: boolean;
  onExitRecheck: () => unknown;
}): SetupTerminalRequest | null {
  const {
    active,
    guidance,
    providerName,
    hostActionsAvailable,
    onExitRecheck,
  } = params;
  if (!guidance) return null;
  return buildBuiltinSetupTerminalRequest({
    providerKind: active.instance.providerKind,
    providerName,
    action: guidance.action,
    command: guidance.command,
    hostActionsAvailable,
    onExitRecheck,
  });
}

// Builds a setup terminal request for a built-in CLI login command (excluding Antigravity inline OAuth).
export function buildLoginSetupRequest(params: {
  active: ProviderInstanceState;
  providerName: string;
  hostActionsAvailable: boolean;
  onExitRecheck: () => unknown;
}): SetupTerminalRequest | null {
  const { active, providerName, hostActionsAvailable, onExitRecheck } = params;
  if (!hostActionsAvailable) return null;
  const kind = active.instance.providerKind;
  if (!isBuiltinProviderId(kind) || kind === "antigravity") return null;
  const command = active.meta.loginCommand?.command;
  if (!command) return null;
  return {
    provider: kind as BuiltinProvider,
    action: "login",
    providerName,
    command,
    label: `${providerName} (login)`,
    onExitRecheck,
  };
}

// Opens the global embedded setup terminal modal for the given host-validated request.
export function launchSetupTerminal(request: SetupTerminalRequest): void {
  useSetupTerminalStore.getState().openSetupTerminal(request);
}
