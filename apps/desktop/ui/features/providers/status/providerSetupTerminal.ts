/**
 * Pure helpers mapping built-in provider guidance and login commands to workspace-free
 * setup terminal modal requests without coupling `features/providers` to `features/terminal`.
 */
import type {
  BuiltinProvider,
  CliCommandGuidance,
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

// Builds a setup terminal request for a built-in provider's official install or upgrade command.
export function buildGuidanceSetupRequest(params: {
  active: ProviderInstanceState;
  guidance: CliCommandGuidance | null;
  providerName: string;
  hostActionsAvailable: boolean;
  onExitRecheck: () => Promise<void> | void;
}): SetupTerminalRequest | null {
  const {
    active,
    guidance,
    providerName,
    hostActionsAvailable,
    onExitRecheck,
  } = params;
  if (!hostActionsAvailable || !guidance?.command) return null;
  if (!isBuiltinProviderId(active.instance.providerKind)) return null;
  const action = toSetupGuidanceAction(guidance.action);
  if (!action) return null;
  return {
    provider: active.instance.providerKind as BuiltinProvider,
    action,
    providerName,
    command: guidance.command,
    label: `${providerName} (${action})`,
    onExitRecheck,
  };
}

// Builds a setup terminal request for a built-in CLI login command (excluding Antigravity inline OAuth).
export function buildLoginSetupRequest(params: {
  active: ProviderInstanceState;
  providerName: string;
  hostActionsAvailable: boolean;
  onExitRecheck: () => Promise<void> | void;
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
