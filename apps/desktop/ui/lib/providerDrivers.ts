/**
 * Pure provider driver capability baselines, accent dot class lookup, and secret-free
 * ProviderLaunchSpec projection shared across threads, workspace, and providers without
 * importing business features or i18n.
 */
import {
  DEFAULT_DRIVER_ACCENT_COLOR,
  DEFAULT_DRIVER_CAPABILITIES,
  type ProviderAccentColor,
  type ProviderCapabilities,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderLaunchSpec,
} from "@pamu/contracts";
import { getInstanceExecutablePath } from "@/agent/shell";

export { DEFAULT_DRIVER_ACCENT_COLOR, DEFAULT_DRIVER_CAPABILITIES };

/** Static Tailwind background utility classes for each ProviderAccentColor preset. */
export const PROVIDER_ACCENT_DOT_CLASS: Readonly<
  Record<ProviderAccentColor, string>
> = {
  blue: "bg-provider-accent-blue",
  emerald: "bg-provider-accent-emerald",
  amber: "bg-provider-accent-amber",
  rose: "bg-provider-accent-rose",
  violet: "bg-provider-accent-violet",
  cyan: "bg-provider-accent-cyan",
  orange: "bg-provider-accent-orange",
  slate: "bg-provider-accent-slate",
};

/** Narrow provider instance summary shape passed from shell to threads/session-import without importing provider internals. */
export interface ProviderInstanceSummary {
  instance: ProviderInstanceConfig;
  capabilities: ProviderCapabilities;
}

// Returns the authoritative Rust-exported baseline capabilities for any driver ID (falling back to ACP).
export function getDefaultDriverCapabilities(
  providerId: string,
): ProviderCapabilities {
  if (providerId in DEFAULT_DRIVER_CAPABILITIES) {
    return DEFAULT_DRIVER_CAPABILITIES[providerId as ProviderDriverKind];
  }
  return DEFAULT_DRIVER_CAPABILITIES.acp;
}

// Returns the semantic Tailwind background utility class for an instance accent color.
export function resolveAccentDotClass(
  accentColor: ProviderAccentColor | null | undefined,
  driver?: ProviderDriverKind,
): string {
  const effective =
    accentColor ?? (driver ? DEFAULT_DRIVER_ACCENT_COLOR[driver] : "slate");
  return (
    PROVIDER_ACCENT_DOT_CLASS[effective] ?? PROVIDER_ACCENT_DOT_CLASS.slate
  );
}

// Projects one configured ProviderInstanceConfig into secret-free ProviderLaunchSpec for runtime IPC.
export function buildInstanceProviderSettings(
  instance: ProviderInstanceConfig,
): ProviderLaunchSpec {
  return {
    provider: instance.driver,
    instanceId: instance.id,
    executablePath: getInstanceExecutablePath(instance),
    serverUrl:
      instance.config.driver === "opencode" ? instance.config.serverUrl : null,
    driverConfig: instance.config,
  };
}
