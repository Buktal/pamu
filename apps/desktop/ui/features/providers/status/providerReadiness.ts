/**
 * Pure projection layer translating raw ProviderStatus probe responses into explicit UI states.
 * Generalized across arbitrary configured Provider Instances (5 built-ins + multi-account + generic ACP).
 */

import type {
  AcpAuthMethodInfo,
  CliGuidanceAction,
  ProviderAuthStatus,
  ProviderCapabilities,
  ProviderDiagnosticCode,
  ProviderDiagnosticItem,
  ProviderInstanceConfig,
  ProviderStatus,
  ProviderUnavailableKind,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import { stripWindowsVerbatimPrefix } from "@/lib/executionRoot";
import { normalizePathInput } from "@/state";

export { normalizePathInput, stripWindowsVerbatimPrefix };

export type ProviderReadinessKind =
  | "checking"
  | "cli-missing"
  | "path-invalid"
  | "cli-unavailable"
  | "unauthenticated"
  | "auth-unknown"
  | "ready";

export interface ProviderReadiness {
  kind: ProviderReadinessKind;
  cliAvailable: boolean;
  canEnterWorkbench: boolean;
  version: string | null;
  executablePath: string | null;
  auth: ProviderAuthStatus | null;
  errorReason: string | null;
  diagnostics: ProviderDiagnosticItem[];
  negotiatedCapabilities: ProviderCapabilities | null;
  authMethods: AcpAuthMethodInfo[];
}

export type InstanceReadinessMap = Record<string, ProviderReadiness>;

export interface ReadinessBadgeSpec {
  labelKey: TranslationKey;
  dotClass: string;
  pillClass: string;
}

export const CHECKING_READINESS: ProviderReadiness = {
  kind: "checking",
  cliAvailable: false,
  canEnterWorkbench: false,
  version: null,
  executablePath: null,
  auth: null,
  errorReason: null,
  diagnostics: [],
  negotiatedCapabilities: null,
  authMethods: [],
};

// Maps a typed `ProviderDiagnosticCode` to a readiness override, or null to fall back to `kind`.
function mapDiagnosticUnavailableKind(
  code: ProviderDiagnosticCode,
  hasCustomPath: boolean,
): "cli-missing" | "path-invalid" | "cli-unavailable" | null {
  switch (code) {
    case "opencode_v1_unsupported":
    case "claude_node_missing":
    case "claude_node_too_old":
    case "claude_node_error":
    case "claude_bridge_missing":
    case "claude_bridge_unreadable":
    case "pi_invalid_launch_args":
      return "cli-unavailable";
    case "claude_cli_missing":
      return hasCustomPath ? "path-invalid" : "cli-missing";
    case "claude_cli_error":
      return hasCustomPath ? "path-invalid" : "cli-unavailable";
    case "claude_node_ready":
    case "claude_bridge_ready":
    case "claude_cli_ready":
    case "codex_shadow_home":
    case "codex_shadow_link":
      return null;
  }
}

// Classifies a structured Unavailable probe outcome + diagnostics into missing CLI, invalid
// custom path, or prerequisite failure, branching solely on the Rust-exported unavailability kind.
function classifyUnavailableKind(
  kind: ProviderUnavailableKind,
  hasCustomPath: boolean,
  diagnostics: readonly ProviderDiagnosticItem[],
): "cli-missing" | "path-invalid" | "cli-unavailable" {
  let cliOverride: "cli-missing" | "path-invalid" | "cli-unavailable" | null =
    null;
  for (const item of diagnostics) {
    const mapped = mapDiagnosticUnavailableKind(item.code, hasCustomPath);
    if (mapped === "cli-unavailable") return "cli-unavailable";
    if (mapped) cliOverride = mapped;
  }
  if (cliOverride) return cliOverride;
  switch (kind) {
    case "executableNotFound":
      return "path-invalid";
    case "notOnPath":
      return "cli-missing";
    case "launchFailed":
      return hasCustomPath ? "path-invalid" : "cli-unavailable";
    case "other":
      return "cli-unavailable";
  }
}

// Classifies one provider instance probe snapshot into an explicit, UI-ready state model.
export function deriveProviderReadiness(input: {
  status: ProviderStatus | undefined;
  isFetching: boolean;
  configuredPath: string | null;
  probeError: string | null;
}): ProviderReadiness {
  const { status, isFetching, configuredPath, probeError } = input;
  const hasCustomPath = Boolean(configuredPath?.trim());

  if ((isFetching && !status) || (!status && !probeError)) {
    return CHECKING_READINESS;
  }

  if (probeError) {
    // Transport-level probe command failures carry structured `CommandFailureCode`s unrelated
    // to CLI readiness, so they always classify as generic unavailability; the message stays
    // as display text only.
    return {
      ...CHECKING_READINESS,
      kind: "cli-unavailable",
      errorReason: probeError,
    };
  }

  if (!status || status.status === "unavailable") {
    const reason = status?.status === "unavailable" ? status.reason : "";
    const unavailableKind =
      status?.status === "unavailable" ? status.kind : "other";
    const diagnostics = status?.diagnostics ?? [];
    return {
      ...CHECKING_READINESS,
      kind: classifyUnavailableKind(
        unavailableKind,
        hasCustomPath,
        diagnostics,
      ),
      errorReason: reason || null,
      diagnostics,
    };
  }

  const kind: ProviderReadinessKind =
    status.auth.status === "authenticated" ||
    status.auth.status === "notRequired"
      ? "ready"
      : status.auth.status === "unauthenticated"
        ? "unauthenticated"
        : "auth-unknown";

  return {
    kind,
    cliAvailable: true,
    canEnterWorkbench: kind !== "unauthenticated",
    version: status.version,
    executablePath: status.executablePath,
    auth: status.auth,
    errorReason: null,
    diagnostics: status.diagnostics ?? [],
    negotiatedCapabilities: status.capabilities ?? null,
    authMethods: status.authMethods ?? [],
  };
}

// Maps ProviderReadiness kind to a semantic dot, pill surface, and localized status key.
export function readinessBadgeSpec(
  kind: ProviderReadinessKind,
): ReadinessBadgeSpec {
  switch (kind) {
    case "ready":
      return {
        labelKey: "provider.statusReady",
        dotClass: "bg-success",
        pillClass: "bg-success-surface text-success-surface-foreground",
      };
    case "unauthenticated":
      return {
        labelKey: "provider.statusUnauthenticated",
        dotClass: "bg-warning",
        pillClass: "bg-warning-surface text-warning-surface-foreground",
      };
    case "auth-unknown":
      return {
        labelKey: "provider.statusAuthUnknown",
        dotClass: "bg-warning",
        pillClass: "bg-warning-surface text-warning-surface-foreground",
      };
    case "path-invalid":
      return {
        labelKey: "provider.statusPathInvalid",
        dotClass: "bg-destructive",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "cli-missing":
      return {
        labelKey: "provider.statusCliMissing",
        dotClass: "bg-destructive",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "cli-unavailable":
      return {
        labelKey: "provider.statusUnavailable",
        dotClass: "bg-destructive",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "checking":
      return {
        labelKey: "provider.statusChecking",
        dotClass: "bg-muted-foreground",
        pillClass: "bg-surface text-muted-foreground",
      };
  }
}

// Extracts a clean `v1.2.3` label from a raw CLI version string such as `2.1.347 (Claude Code)`.
export function formatProviderVersion(raw: string | null): string | null {
  if (!raw) return null;
  const match = raw.match(/\d+(?:\.\d+)+[\w.+-]*/);
  return match ? `v${match[0]}` : raw.trim() || null;
}

// Resolves the single official-channel CLI command (if any) that fixes the current readiness state.
export function resolveGuidanceAction(
  readiness: ProviderReadiness,
  updateAvailable: boolean,
): CliGuidanceAction | null {
  if (readiness.kind === "cli-missing") return "install";
  if (
    readiness.diagnostics.some(
      (item) => item.code === "opencode_v1_unsupported",
    )
  ) {
    return "upgrade";
  }
  if (readiness.cliAvailable && updateAvailable) return "upgrade";
  return null;
}

// Returns whether at least one enabled provider instance is launchable enough to enter the workbench.
export function hasAnyWorkbenchReadyInstance(
  instances: readonly ProviderInstanceConfig[],
  readinessMap: InstanceReadinessMap,
): boolean {
  return instances.some(
    (inst) => inst.enabled && Boolean(readinessMap[inst.id]?.canEnterWorkbench),
  );
}

// Picks the active provider instance ID: explicit enabled choice first, then first enabled ready/usable instance.
export function resolveActiveInstanceId(
  preferredInstanceId: string | null,
  instances: readonly ProviderInstanceConfig[],
  readinessMap: InstanceReadinessMap,
): string {
  const enabled = instances.filter((inst) => inst.enabled);
  const pool = enabled.length > 0 ? enabled : instances;
  if (
    preferredInstanceId &&
    pool.some((inst) => inst.id === preferredInstanceId)
  ) {
    return preferredInstanceId;
  }
  const authenticated = pool.find(
    (inst) => readinessMap[inst.id]?.kind === "ready",
  );
  if (authenticated) return authenticated.id;
  const usable = pool.find((inst) => readinessMap[inst.id]?.canEnterWorkbench);
  if (usable) return usable.id;
  return pool[0]?.id ?? "claude";
}

// Reports whether first-launch startup is still waiting on initial probes before routing to Home or Onboarding.
export function isInitialOnboardingProbing(input: {
  hydrated: boolean;
  onboardingDismissed: boolean;
  instances: readonly ProviderInstanceConfig[];
  readinessMap: InstanceReadinessMap;
}): boolean {
  if (input.onboardingDismissed) return false;
  if (!input.hydrated) return true;
  const enabled = input.instances.filter((inst) => inst.enabled);
  if (enabled.length === 0) return false;
  const entries = enabled.map(
    (inst) => input.readinessMap[inst.id] ?? CHECKING_READINESS,
  );
  if (entries.some((entry) => entry.kind === "ready")) return false;
  return entries.some((entry) => entry.kind === "checking");
}

// Determines whether the first-launch onboarding stage should replace the home canvas.
export function shouldShowFirstLaunchOnboarding(input: {
  hydrated: boolean;
  onboardingDismissed: boolean;
  instances: readonly ProviderInstanceConfig[];
  readinessMap: InstanceReadinessMap;
}): boolean {
  if (!input.hydrated || input.onboardingDismissed) {
    return false;
  }
  const enabled = input.instances.filter((inst) => inst.enabled);
  if (enabled.length === 0) return true;
  const entries = enabled.map(
    (inst) => input.readinessMap[inst.id] ?? CHECKING_READINESS,
  );
  if (entries.some((entry) => entry.kind === "ready")) {
    return false;
  }
  if (entries.some((entry) => entry.kind === "checking")) {
    return false;
  }
  return true;
}
