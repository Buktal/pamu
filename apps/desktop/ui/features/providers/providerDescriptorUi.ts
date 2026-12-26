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
  buildInstanceProviderSettings,
  createDefaultProviderConfig,
  DEFAULT_PROVIDER_ACCENT_COLOR,
  isBuiltinProviderId,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
} from "@/lib/providerDescriptors";

export {
  ALL_PROVIDER_IDS,
  BUILTIN_PROVIDER_IDS,
  buildInstanceProviderSettings,
  createDefaultProviderConfig,
  isBuiltinProviderId,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
};

export interface ProviderCommandHint {
  command: string;
  labelKey: TranslationKey;
}

export interface ProviderUiMeta {
  id: ProviderKind;
  nameKey: TranslationKey;
  shortNameKey: TranslationKey;
  subtitleKey: TranslationKey;
  pathPlaceholderWindowsKey: TranslationKey;
  pathPlaceholderUnixKey: TranslationKey;
  authUnknownHintKey: TranslationKey;
  defaultAccentColor: ProviderAccentColor;
  supportsDocs: boolean;
  loginCommand: ProviderCommandHint | null;
  loginHintKey: TranslationKey;
}

export const PROVIDER_ACCENT_LABEL_KEYS: Readonly<
  Record<ProviderAccentColor, TranslationKey>
> = {
  amber: "provider.accentColorAmber",
  rose: "provider.accentColorRose",
  orange: "provider.accentColorOrange",
  emerald: "provider.accentColorEmerald",
  cyan: "provider.accentColorCyan",
  blue: "provider.accentColorBlue",
  indigo: "provider.accentColorIndigo",
  violet: "provider.accentColorViolet",
  pink: "provider.accentColorPink",
  slate: "provider.accentColorSlate",
};

// Maps every accent preset to its localized accessible label using the provided translator.
export function buildAccentColorLabels(
  t: (key: TranslationKey) => string,
): Record<ProviderAccentColor, string> {
  return Object.fromEntries(
    PROVIDER_ACCENT_COLORS.map((color) => [
      color,
      t(PROVIDER_ACCENT_LABEL_KEYS[color]),
    ]),
  ) as Record<ProviderAccentColor, string>;
}

export const PROVIDER_UI_CATALOG: Readonly<
  Record<ProviderKind, ProviderUiMeta>
> = {
  claude: {
    id: "claude",
    nameKey: "provider.claudeName",
    shortNameKey: "provider.claudeShortName",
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
  providerShortName: string,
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
