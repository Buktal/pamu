/**
 * UI-layer provider catalog metadata (i18n translation keys, login command hints) and
 * instance grouping/switcher label presentation built atop `ui/lib/providerDescriptors.ts`.
 */
import type {
  ProviderAccentColor,
  ProviderInstanceConfig,
  ProviderKind,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import {
  ALL_PROVIDER_IDS,
  BUILTIN_PROVIDER_IDS,
  type BuiltinProviderId,
  buildInstanceProviderSettings,
  createDefaultProviderConfig,
  DEFAULT_PROVIDER_ACCENT_COLOR,
  isBuiltinProviderId,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveAccentDotClass,
} from "@/lib/providerDescriptors";

export {
  ALL_PROVIDER_IDS,
  BUILTIN_PROVIDER_IDS,
  type BuiltinProviderId,
  buildInstanceProviderSettings,
  createDefaultProviderConfig,
  isBuiltinProviderId,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveAccentDotClass,
};

export interface ProviderCommandHint {
  command: string;
  labelKey: TranslationKey;
}

export interface ProviderUiMeta {
  id: ProviderKind;
  nameKey: TranslationKey;
  shortNameKey: TranslationKey;
  protocolTagKey: TranslationKey;
  subtitleKey: TranslationKey;
  pathPlaceholderWindowsKey: TranslationKey;
  pathPlaceholderUnixKey: TranslationKey;
  authUnknownHintKey: TranslationKey;
  defaultAccentColor: ProviderAccentColor;
  supportsDocs: boolean;
  loginCommand: ProviderCommandHint | null;
  loginHintKey: TranslationKey;
}

export const PROVIDER_UI_CATALOG: Readonly<
  Record<ProviderKind, ProviderUiMeta>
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
    defaultAccentColor: DEFAULT_PROVIDER_ACCENT_COLOR.claude,
    supportsDocs: true,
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
    defaultAccentColor: DEFAULT_PROVIDER_ACCENT_COLOR.codex,
    supportsDocs: true,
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
    defaultAccentColor: DEFAULT_PROVIDER_ACCENT_COLOR.antigravity,
    supportsDocs: true,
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
    defaultAccentColor: DEFAULT_PROVIDER_ACCENT_COLOR.opencode,
    supportsDocs: true,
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
    defaultAccentColor: DEFAULT_PROVIDER_ACCENT_COLOR.pi,
    supportsDocs: true,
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
    defaultAccentColor: DEFAULT_PROVIDER_ACCENT_COLOR.acp,
    supportsDocs: false,
    loginCommand: null,
    loginHintKey: "provider.acpLoginHint",
  },
};

// Sorts and partitions configured instances into Built-in (5 providers + clones) and Generic ACP groups.
export function groupProviderInstances(
  instances: readonly ProviderInstanceConfig[],
): {
  builtin: ProviderInstanceConfig[];
  acp: ProviderInstanceConfig[];
} {
  const providerRank = new Map<string, number>(
    BUILTIN_PROVIDER_IDS.map((id, index) => [id, index]),
  );
  const builtin: ProviderInstanceConfig[] = [];
  const acp: ProviderInstanceConfig[] = [];

  for (const instance of instances) {
    if (instance.providerKind === "acp") {
      acp.push(instance);
    } else {
      builtin.push(instance);
    }
  }

  builtin.sort((a, b) => {
    const rankDiff =
      (providerRank.get(a.providerKind) ?? 99) -
      (providerRank.get(b.providerKind) ?? 99);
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
  showProviderTag: boolean;
}

// Computes the concise switcher label: clean provider name for a single default instance,
// or custom displayName + semantic accent dot when multiple instances share a provider kind or for ACP.
export function resolveInstanceSwitcherLabel(
  instance: ProviderInstanceConfig,
  visibleInstances: readonly ProviderInstanceConfig[],
  providerShortName: string,
): InstanceSwitcherLabel {
  const sameKindCount = visibleInstances.filter(
    (entry) => entry.providerKind === instance.providerKind,
  ).length;
  const isSingleDefault =
    instance.builtinDefault &&
    instance.providerKind !== "acp" &&
    sameKindCount <= 1;

  if (isSingleDefault) {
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
