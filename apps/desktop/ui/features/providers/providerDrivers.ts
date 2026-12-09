/**
 * Declares the 5 first-class built-in provider drivers plus the generic ACP driver,
 * semantic accent color presets, instance grouping/labeling rules, and default config builders.
 * Mirrors Rust source-of-truth contracts in `core/provider-api/src/instances/` and `apps/desktop/src-tauri/src/installer/`.
 * Zero raw hex/rgb/hsl/oklch literals are used here; accent presets bind to App.css tokens.
 */
import {
  type HostPlatform,
  MAX_PROVIDER_INSTANCES,
  type ProviderAccentColor,
  type ProviderDriverConfig,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderSettings,
} from "@pamu/contracts";
import { getInstanceExecutablePath } from "@/agent/shell";
import type { TranslationKey } from "@/i18n";

export { MAX_PROVIDER_INSTANCES };

/** Canonical ordering of the 5 built-in first-class drivers. */
export const BUILTIN_DRIVER_IDS = [
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "pi",
] as const;

export type BuiltinDriverId = (typeof BUILTIN_DRIVER_IDS)[number];

/** All 6 supported provider driver kinds (5 built-ins + 1 generic ACP). */
export const ALL_DRIVER_IDS = [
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
  slate: "bg-provider-accent-slate",
};

export interface ProviderCommandHint {
  command: string;
  labelKey: TranslationKey;
}

export interface ProviderDriverMeta {
  id: ProviderDriverKind;
  nameKey: TranslationKey;
  shortNameKey: TranslationKey;
  protocolTagKey: TranslationKey;
  subtitleKey: TranslationKey;
  pathPlaceholderWindowsKey: TranslationKey;
  pathPlaceholderUnixKey: TranslationKey;
  authUnknownHintKey: TranslationKey;
  defaultAccentColor: ProviderAccentColor;
  supportsInstaller: boolean;
  supportsDocs: boolean;
  installCommands: Record<HostPlatform, readonly ProviderCommandHint[]>;
  loginCommand: ProviderCommandHint | null;
  loginHintKey: TranslationKey;
}

const CODEX_INSTALL_HINTS: readonly ProviderCommandHint[] = [
  {
    command: "npm i -g @openai/codex",
    labelKey: "provider.copyInstallCommand",
  },
];

const CLAUDE_UNIX_INSTALL_HINTS: readonly ProviderCommandHint[] = [
  {
    command: "curl -fsSL https://claude.ai/install.sh | bash",
    labelKey: "provider.copyInstallCommand",
  },
  {
    command: "npm i -g @anthropic-ai/claude-code",
    labelKey: "provider.copyNpmInstallCommand",
  },
];

const ANTIGRAVITY_UNIX_INSTALL_HINTS: readonly ProviderCommandHint[] = [
  {
    command: "curl -fsSL https://antigravity.google/cli/install.sh | sh",
    labelKey: "provider.copyInstallCommand",
  },
];

const OPENCODE_UNIX_INSTALL_HINTS: readonly ProviderCommandHint[] = [
  {
    command: "curl -fsSL https://opencode.ai/install | bash",
    labelKey: "provider.copyInstallCommand",
  },
];

const PI_INSTALL_HINTS: readonly ProviderCommandHint[] = [
  {
    command: "npm i -g @earendil-works/pi-coding-agent",
    labelKey: "provider.copyNpmInstallCommand",
  },
];

export const PROVIDER_DRIVER_CATALOG: Readonly<
  Record<ProviderDriverKind, ProviderDriverMeta>
> = {
  claude: {
    id: "claude",
    nameKey: "provider.claudeName",
    shortNameKey: "provider.claudeShortName",
    protocolTagKey: "provider.tagNative",
    subtitleKey: "provider.claudeSubtitle",
    pathPlaceholderWindowsKey: "provider.claudePathWindows",
    pathPlaceholderUnixKey: "provider.claudePathUnix",
    authUnknownHintKey: "provider.authUnknownHint",
    defaultAccentColor: "orange",
    supportsInstaller: true,
    supportsDocs: true,
    installCommands: {
      windows: [
        {
          command: "irm https://claude.ai/install.ps1 | iex",
          labelKey: "provider.copyInstallCommand",
        },
        {
          command: "npm i -g @anthropic-ai/claude-code",
          labelKey: "provider.copyNpmInstallCommand",
        },
      ],
      macos: CLAUDE_UNIX_INSTALL_HINTS,
      linux: CLAUDE_UNIX_INSTALL_HINTS,
    },
    loginCommand: {
      command: "claude auth login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.claudeLoginHint",
  },
  codex: {
    id: "codex",
    nameKey: "provider.codexName",
    shortNameKey: "provider.codexShortName",
    protocolTagKey: "provider.tagNative",
    subtitleKey: "provider.codexSubtitle",
    pathPlaceholderWindowsKey: "provider.codexPathWindows",
    pathPlaceholderUnixKey: "provider.codexPathUnix",
    authUnknownHintKey: "provider.authUnknownHint",
    defaultAccentColor: "emerald",
    supportsInstaller: true,
    supportsDocs: true,
    installCommands: {
      windows: CODEX_INSTALL_HINTS,
      linux: CODEX_INSTALL_HINTS,
      macos: [
        ...CODEX_INSTALL_HINTS,
        {
          command: "brew install --cask codex",
          labelKey: "provider.copyBrewCommand",
        },
      ],
    },
    loginCommand: {
      command: "codex login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.codexLoginHint",
  },
  antigravity: {
    id: "antigravity",
    nameKey: "provider.antigravityName",
    shortNameKey: "provider.antigravityShortName",
    protocolTagKey: "provider.tagAcp",
    subtitleKey: "provider.antigravitySubtitle",
    pathPlaceholderWindowsKey: "provider.antigravityPathWindows",
    pathPlaceholderUnixKey: "provider.antigravityPathUnix",
    authUnknownHintKey: "provider.antigravityAuthUnknownHint",
    defaultAccentColor: "blue",
    supportsInstaller: true,
    supportsDocs: true,
    installCommands: {
      windows: [
        {
          command: "irm https://antigravity.google/cli/install.ps1 | iex",
          labelKey: "provider.copyInstallCommand",
        },
      ],
      macos: ANTIGRAVITY_UNIX_INSTALL_HINTS,
      linux: ANTIGRAVITY_UNIX_INSTALL_HINTS,
    },
    loginCommand: {
      command: "agy acp --login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.antigravityLoginHint",
  },
  opencode: {
    id: "opencode",
    nameKey: "provider.opencodeName",
    shortNameKey: "provider.opencodeShortName",
    protocolTagKey: "provider.tagHttp",
    subtitleKey: "provider.opencodeSubtitle",
    pathPlaceholderWindowsKey: "provider.opencodePathWindows",
    pathPlaceholderUnixKey: "provider.opencodePathUnix",
    authUnknownHintKey: "provider.opencodeAuthUnknownHint",
    defaultAccentColor: "violet",
    supportsInstaller: true,
    supportsDocs: true,
    installCommands: {
      windows: [
        {
          command: "irm https://opencode.ai/install.ps1 | iex",
          labelKey: "provider.copyInstallCommand",
        },
      ],
      macos: OPENCODE_UNIX_INSTALL_HINTS,
      linux: OPENCODE_UNIX_INSTALL_HINTS,
    },
    loginCommand: {
      command: "opencode auth login",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.opencodeLoginHint",
  },
  pi: {
    id: "pi",
    nameKey: "provider.piName",
    shortNameKey: "provider.piShortName",
    protocolTagKey: "provider.tagRpc",
    subtitleKey: "provider.piSubtitle",
    pathPlaceholderWindowsKey: "provider.piPathWindows",
    pathPlaceholderUnixKey: "provider.piPathUnix",
    authUnknownHintKey: "provider.piAuthUnknownHint",
    defaultAccentColor: "cyan",
    supportsInstaller: true,
    supportsDocs: true,
    installCommands: {
      windows: PI_INSTALL_HINTS,
      macos: PI_INSTALL_HINTS,
      linux: PI_INSTALL_HINTS,
    },
    loginCommand: {
      command: "pi",
      labelKey: "provider.copyLoginCommand",
    },
    loginHintKey: "provider.piLoginHint",
  },
  acp: {
    id: "acp",
    nameKey: "provider.acpName",
    shortNameKey: "provider.acpShortName",
    protocolTagKey: "provider.tagAcp",
    subtitleKey: "provider.acpSubtitle",
    pathPlaceholderWindowsKey: "provider.acpPathWindows",
    pathPlaceholderUnixKey: "provider.acpPathUnix",
    authUnknownHintKey: "provider.acpAuthUnknownHint",
    defaultAccentColor: "slate",
    supportsInstaller: false,
    supportsDocs: false,
    installCommands: {
      windows: [],
      macos: [],
      linux: [],
    },
    loginCommand: null,
    loginHintKey: "provider.acpLoginHint",
  },
};

// Checks whether a string identifies one of the 5 built-in first-class drivers.
export function isBuiltinDriverId(
  value: string | null | undefined,
): value is BuiltinDriverId {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "antigravity" ||
    value === "opencode" ||
    value === "pi"
  );
}

// Checks whether a string identifies any supported ProviderDriverKind (5 built-ins + acp).
export function isProviderDriverKind(
  value: string | null | undefined,
): value is ProviderDriverKind {
  return isBuiltinDriverId(value) || value === "acp";
}

// Returns the semantic Tailwind background utility class for an instance accent color.
export function resolveAccentDotClass(
  accentColor: ProviderAccentColor | null | undefined,
  driver?: ProviderDriverKind,
): string {
  const effective =
    accentColor ??
    (driver ? PROVIDER_DRIVER_CATALOG[driver].defaultAccentColor : "slate");
  return (
    PROVIDER_ACCENT_DOT_CLASS[effective] ?? PROVIDER_ACCENT_DOT_CLASS.slate
  );
}

// Constructs a clean default typed driver configuration block for a newly created instance.
export function createDefaultDriverConfig(
  driver: ProviderDriverKind,
): ProviderDriverConfig {
  switch (driver) {
    case "claude":
      return {
        driver: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      };
    case "codex":
      return {
        driver: "codex",
        binaryPath: null,
        homePath: null,
        shadowHomePath: null,
        customModels: [],
      };
    case "antigravity":
      return {
        driver: "antigravity",
        binaryPath: null,
        authMethod: "oauth-personal",
        apiKeySecretRef: null,
        gcpProject: null,
        gcpLocation: null,
        customModels: [],
      };
    case "opencode":
      return {
        driver: "opencode",
        binaryPath: null,
        serverUrl: null,
        serverPasswordSecretRef: null,
        customModels: [],
      };
    case "pi":
      return {
        driver: "pi",
        binaryPath: null,
        launchArgs: null,
        customModels: [],
      };
    case "acp":
      return {
        driver: "acp",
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

// Projects one configured ProviderInstanceConfig into secret-free ProviderSettings for runtime IPC.
export function buildInstanceProviderSettings(
  instance: ProviderInstanceConfig,
): ProviderSettings {
  return {
    provider: instance.driver,
    instanceId: instance.id,
    executablePath: getInstanceExecutablePath(instance),
    serverUrl:
      instance.config.driver === "opencode" ? instance.config.serverUrl : null,
    driverConfig: instance.config,
  };
}

// Sorts and partitions configured instances into Built-in (5 drivers + clones) and Generic ACP groups.
export function groupProviderInstances(
  instances: readonly ProviderInstanceConfig[],
): {
  builtin: ProviderInstanceConfig[];
  acp: ProviderInstanceConfig[];
} {
  const driverRank = new Map<string, number>(
    BUILTIN_DRIVER_IDS.map((id, index) => [id, index]),
  );
  const builtin: ProviderInstanceConfig[] = [];
  const acp: ProviderInstanceConfig[] = [];

  for (const instance of instances) {
    if (instance.driver === "acp") {
      acp.push(instance);
    } else {
      builtin.push(instance);
    }
  }

  builtin.sort((a, b) => {
    const rankDiff =
      (driverRank.get(a.driver) ?? 99) - (driverRank.get(b.driver) ?? 99);
    if (rankDiff !== 0) return rankDiff;
    if (a.builtinDefault !== b.builtinDefault) {
      return a.builtinDefault ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });

  acp.sort((a, b) => a.displayName.localeCompare(b.displayName));

  return { builtin, acp };
}

export interface InstanceSwitcherLabel {
  label: string;
  showAccentDot: boolean;
  showDriverTag: boolean;
}

// Computes the concise switcher label: clean provider name for a single default instance,
// or custom displayName + semantic accent dot when multiple instances share a driver or for ACP.
export function resolveInstanceSwitcherLabel(
  instance: ProviderInstanceConfig,
  visibleInstances: readonly ProviderInstanceConfig[],
  driverShortName: string,
): InstanceSwitcherLabel {
  const sameDriverCount = visibleInstances.filter(
    (entry) => entry.driver === instance.driver,
  ).length;
  const isSingleDefault =
    instance.builtinDefault &&
    instance.driver !== "acp" &&
    sameDriverCount <= 1;

  if (isSingleDefault) {
    const trimmed = instance.displayName.trim();
    const isCustomized =
      trimmed.length > 0 &&
      trimmed.toLowerCase() !== driverShortName.toLowerCase() &&
      trimmed.toLowerCase() !==
        (instance.driver === "antigravity"
          ? "google antigravity"
          : driverShortName.toLowerCase());
    return {
      label: isCustomized ? trimmed : driverShortName,
      showAccentDot: isCustomized,
      showDriverTag: false,
    };
  }

  return {
    label: instance.displayName.trim() || driverShortName,
    showAccentDot: true,
    showDriverTag: true,
  };
}
