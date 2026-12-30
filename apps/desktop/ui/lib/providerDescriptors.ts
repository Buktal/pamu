/**
 * Canonical static provider descriptors: built-in and generic ACP IDs, display names,
 * Rust-mirrored capability baselines, semantic accent presets, executable path extraction,
 * default typed config builders, and secret-free ProviderLaunchSpec projection.
 * Strictly zero business-feature or i18n imports so every layer can import cleanly.
 */
import {
  DEFAULT_PROVIDER_ACCENT_COLOR,
  DEFAULT_PROVIDER_CAPABILITIES,
  MAX_PROVIDER_INSTANCES,
  type ProviderAccentColor,
  type ProviderCapabilities,
  type ProviderConfig,
  type ProviderInstanceConfig,
  type ProviderKind,
  type ProviderLaunchSpec,
} from "@pamu/contracts";

export {
  DEFAULT_PROVIDER_ACCENT_COLOR,
  DEFAULT_PROVIDER_CAPABILITIES,
  MAX_PROVIDER_INSTANCES,
};

/** Canonical ordering of the 5 built-in first-class providers. */
export const BUILTIN_PROVIDER_IDS = [
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "pi",
] as const;

export type BuiltinProviderId = (typeof BUILTIN_PROVIDER_IDS)[number];

/** All 6 supported provider kinds (5 built-ins + 1 generic ACP). */
export const ALL_PROVIDER_IDS = [
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "pi",
  "acp",
] as const;

/** Ordered semantic accent color preset IDs mapped to App.css tokens. */
export const PROVIDER_ACCENT_COLORS: readonly ProviderAccentColor[] = [
  "blue",
  "emerald",
  "amber",
  "rose",
  "violet",
  "cyan",
  "orange",
  "pink",
  "indigo",
  "slate",
] as const;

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
  pink: "bg-provider-accent-pink",
  indigo: "bg-provider-accent-indigo",
  slate: "bg-provider-accent-slate",
};

/** Canonical brand display names matching Rust `ProviderKind::default_display_name`. */
export const PROVIDER_DISPLAY_NAMES: Readonly<Record<ProviderKind, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Google Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
  acp: "Generic ACP",
};

/** Narrow provider instance summary shape passed from shell to threads/session-import without importing provider internals. */
export interface ProviderInstanceSummary {
  instance: ProviderInstanceConfig;
  capabilities: ProviderCapabilities;
}

// Checks whether a string identifies one of the 5 built-in first-class providers.
export function isBuiltinProviderId(
  value: string | null | undefined,
): value is BuiltinProviderId {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "antigravity" ||
    value === "opencode" ||
    value === "pi"
  );
}

/** Canonical display names for IDE-only discovery sources shown in Rules and MCP settings. */
const IDE_SOURCE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  cursor: "Cursor",
  windsurf: "Windsurf",
  copilot: "GitHub Copilot",
  vscode: "VS Code",
};

// Returns the canonical display label for a known provider or IDE ID while preserving unknown identifiers.
export function providerDisplayLabel(providerId: string): string {
  if (providerId in PROVIDER_DISPLAY_NAMES) {
    return PROVIDER_DISPLAY_NAMES[providerId as ProviderKind];
  }
  const ideLabel = IDE_SOURCE_DISPLAY_NAMES[providerId];
  if (ideLabel) {
    return ideLabel;
  }
  return providerId;
}

// Returns the authoritative Rust-exported baseline capabilities for any provider ID (falling back to ACP).
export function getDefaultProviderCapabilities(
  providerId: string,
): ProviderCapabilities {
  if (providerId in DEFAULT_PROVIDER_CAPABILITIES) {
    return DEFAULT_PROVIDER_CAPABILITIES[providerId as ProviderKind];
  }
  return DEFAULT_PROVIDER_CAPABILITIES.acp;
}

// Returns the semantic Tailwind background utility class for an instance accent color.
export function resolveAccentDotClass(
  accentColor: ProviderAccentColor | null | undefined,
  providerKind?: ProviderKind,
): string {
  const effective =
    accentColor ??
    (providerKind ? DEFAULT_PROVIDER_ACCENT_COLOR[providerKind] : "slate");
  return (
    PROVIDER_ACCENT_DOT_CLASS[effective] ?? PROVIDER_ACCENT_DOT_CLASS.slate
  );
}

// Extracts the configured executable or command path from a typed provider config block.
export function getInstanceExecutablePath(
  instance: ProviderInstanceConfig | undefined,
): string | null {
  if (!instance) return null;
  if (instance.config.providerKind === "acp") {
    return instance.config.commandPath;
  }
  return instance.config.binaryPath;
}

// Constructs a clean default typed provider configuration block for a newly created instance.
export function createDefaultProviderConfig(
  providerKind: ProviderKind,
): ProviderConfig {
  switch (providerKind) {
    case "claude":
      return {
        providerKind: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      };
    case "codex":
      return {
        providerKind: "codex",
        binaryPath: null,
        homePath: null,
        shadowHomePath: null,
        customModels: [],
      };
    case "antigravity":
      return {
        providerKind: "antigravity",
        binaryPath: null,
        authMethod: "oauth-personal",
        apiKeySecretRef: null,
        gcpProject: null,
        gcpLocation: null,
        customModels: [],
      };
    case "opencode":
      return {
        providerKind: "opencode",
        binaryPath: null,
        serverUrl: null,
        serverPasswordSecretRef: null,
        customModels: [],
      };
    case "pi":
      return {
        providerKind: "pi",
        binaryPath: null,
        launchArgs: null,
        customModels: [],
      };
    case "acp":
      return {
        providerKind: "acp",
        source: "local",
        agentId: null,
        commandPath: null,
        commandArgs: [],
        authMethodId: null,
        distribution: null,
        customModels: [],
      };
  }
}

// Projects one configured ProviderInstanceConfig into secret-free ProviderLaunchSpec for runtime IPC.
export function buildInstanceProviderSettings(
  instance: ProviderInstanceConfig,
): ProviderLaunchSpec {
  return {
    provider: instance.providerKind,
    instanceId: instance.id,
    executablePath: getInstanceExecutablePath(instance),
    serverUrl:
      instance.config.providerKind === "opencode"
        ? instance.config.serverUrl
        : null,
    providerConfig: instance.config,
  };
}

// Computes a deterministic, secret-free fingerprint of an instance's environment entries
// so React Query catalog caches isolate Official Login vs API Key mode and Base URL edits.
export function computeInstanceEnvironmentFingerprint(
  environment: readonly ProviderInstanceConfig["environment"][number][],
): string {
  return [...environment]
    .map((entry) => {
      const name = entry.name.trim();
      if (entry.sensitive) {
        return `${name}:secret:${entry.secretRef ?? ""}`;
      }
      return `${name}:plain:${(entry.value ?? "").trim()}`;
    })
    .sort()
    .join("|");
}

export interface InstanceSwitcherLabel {
  label: string;
  showAccentDot: boolean;
  showProviderTag: boolean;
}

// Orders all configured instances deterministically as one flat list without separating built-in vs ACP.
export function orderProviderInstances(
  instances: readonly ProviderInstanceConfig[],
): ProviderInstanceConfig[] {
  const providerRank = new Map<string, number>(
    ALL_PROVIDER_IDS.map((id, index) => [id, index]),
  );
  return [...instances].sort((a, b) => {
    const rankDiff =
      (providerRank.get(a.providerKind) ?? 99) -
      (providerRank.get(b.providerKind) ?? 99);
    if (rankDiff !== 0) return rankDiff;
    if (a.builtinDefault !== b.builtinDefault) {
      return a.builtinDefault ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });
}

// Computes the concise switcher label: clean provider name for a single instance of a provider kind,
// or custom displayName + semantic accent dot when multiple instances share a provider kind or for ACP.
export function resolveInstanceSwitcherLabel(
  instance: ProviderInstanceConfig,
  visibleInstances: readonly ProviderInstanceConfig[],
  providerShortName: string = providerDisplayLabel(instance.providerKind),
): InstanceSwitcherLabel {
  const sameKindCount = visibleInstances.filter(
    (entry) => entry.providerKind === instance.providerKind,
  ).length;
  const isSingleOfKind = instance.providerKind !== "acp" && sameKindCount <= 1;

  if (isSingleOfKind) {
    const trimmed = instance.displayName.trim();
    const isCustomized =
      trimmed.length > 0 &&
      trimmed.toLowerCase() !== providerShortName.toLowerCase() &&
      trimmed.toLowerCase() !==
        (instance.providerKind === "antigravity"
          ? "google antigravity"
          : providerShortName.toLowerCase());
    return {
      label: isCustomized ? trimmed : providerShortName,
      showAccentDot: isCustomized,
      showProviderTag: false,
    };
  }

  return {
    label: instance.displayName.trim() || providerShortName,
    showAccentDot: true,
    showProviderTag: true,
  };
}
