/**
 * Pure domain view-model helpers for the Agent Marketplace:
 * filter pills, live search, Native vs External grouping, strict official CDN icon validation
 * (mirroring Rust source of truth `core/runtime/src/marketplace/validate.rs`),
 * version-state presentation, card action state machine, and default instance input builder.
 */
import {
  ACP_REGISTRY_ICON_PREFIX,
  type CreateProviderInstanceInput,
  DEFAULT_PROVIDER_ACCENT_COLOR,
  type MarketplaceAgentEntry,
  type MarketplaceVersionState,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { partition } from "es-toolkit";
import type { TFunction } from "i18next";
import type { StatusBadgeTone } from "@/components/StatusBadge";
import {
  createDefaultProviderConfig,
  PROVIDER_UI_CATALOG,
} from "@/features/providers";
import type { TranslationKey } from "@/i18n";
import { fuzzyFilter } from "@/lib/fuzzyFilter";

export type MarketplaceFilterKey =
  "all" | "installed" | "upgradeable" | "builtin" | "external";

export type MarketplaceCardPrimaryAction =
  "install" | "upgrade" | "website" | "add_to_pamu" | "manage";

export interface MarketplaceVersionBadgeSpec {
  labelKey: TranslationKey;
  tone: StatusBadgeTone;
  toneClass: string;
  dotClass: string;
}

export interface GroupedMarketplaceEntries {
  builtin: MarketplaceAgentEntry[];
  external: MarketplaceAgentEntry[];
  externalDirect: MarketplaceAgentEntry[];
  externalWebsite: MarketplaceAgentEntry[];
}

const ALLOWED_ICON_EXTENSIONS = [".svg", ".png"] as const;

// Validates whether an icon URL strictly matches the official ACP Registry CDN allowlist and `.svg`/`.png` suffix.
export function isAllowedMarketplaceIconUrl(
  url: string | null | undefined,
): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith(ACP_REGISTRY_ICON_PREFIX)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    const pathname = parsed.pathname.toLowerCase();
    return ALLOWED_ICON_EXTENSIONS.some((ext) => pathname.endsWith(ext));
  } catch {
    return false;
  }
}

// Derives a concise 1-2 character uppercase brand monogram for fallback avatars when no valid icon is available.
export function buildAgentMonogram(name: string): string {
  const words = name
    .trim()
    .split(/[\s\-_/]+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return "AI";
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return `${words[0][0] ?? ""}${words[1][0] ?? ""}`.toUpperCase();
}

// Determines whether a catalog entry counts as locally installed (present on disk even if unknown version or broken).
export function isMarketplaceEntryInstalled(
  entry: MarketplaceAgentEntry,
): boolean {
  return entry.versionState !== "not_installed";
}

// Resolves configured Pamu instance IDs associated with a catalog entry strictly from live store configs.
export function resolveConfiguredInstanceIds(
  entry: MarketplaceAgentEntry,
  configuredInstances: readonly ProviderInstanceConfig[],
): string[] {
  const ids = new Set<string>();
  for (const instance of configuredInstances) {
    if (entry.origin === "builtin") {
      if (instance.providerKind === entry.providerKind) {
        ids.add(instance.id);
      }
    } else if (
      instance.config.providerKind === "acp" &&
      instance.config.source === "registry" &&
      instance.config.agentId === entry.id
    ) {
      ids.add(instance.id);
    }
  }
  return [...ids];
}

// Determines whether an entry requires manual website installation (uninstalled and lacks a CLI install command).
export function isMarketplaceWebsiteOnlyInstall(
  entry: MarketplaceAgentEntry,
): boolean {
  return entry.versionState === "not_installed" && !entry.hasCliCommand;
}

// Computes the single deterministic primary action for a discovery card based on local state and Pamu membership.
export function resolveMarketplaceCardAction(
  entry: MarketplaceAgentEntry,
  configuredInstanceIds: readonly string[],
): MarketplaceCardPrimaryAction {
  const hasInstance = configuredInstanceIds.length > 0;
  if (entry.versionState === "not_installed") {
    return isMarketplaceWebsiteOnlyInstall(entry) ? "website" : "install";
  }
  if (hasInstance) {
    return "manage";
  }
  if (entry.versionState === "update_available") {
    return "upgrade";
  }
  return "add_to_pamu";
}

// Maps a MarketplaceVersionState to semantic surface/dot classes and localized label keys (zero raw colors).
export function versionBadgeSpec(
  state: MarketplaceVersionState,
): MarketplaceVersionBadgeSpec {
  switch (state) {
    case "up_to_date":
      return {
        labelKey: "marketplace.versionUpToDate",
        tone: "success",
        toneClass: "bg-success-surface text-success-surface-foreground",
        dotClass: "bg-success",
      };
    case "update_available":
      return {
        labelKey: "marketplace.versionUpdateAvailable",
        tone: "info",
        toneClass: "bg-info-surface text-info-surface-foreground",
        dotClass: "bg-info",
      };
    case "installed_unknown_version":
      return {
        labelKey: "marketplace.versionUnknown",
        tone: "neutral",
        toneClass: "bg-surface text-muted-foreground",
        dotClass: "bg-muted-foreground",
      };
    case "installed_but_broken":
      return {
        labelKey: "marketplace.versionBroken",
        tone: "destructive",
        toneClass: "bg-destructive-surface text-destructive-surface-foreground",
        dotClass: "bg-destructive",
      };
    case "not_installed":
      return {
        labelKey: "marketplace.versionNotInstalled",
        tone: "neutral",
        toneClass: "bg-surface text-subtle-foreground",
        dotClass: "bg-subtle-foreground",
      };
  }
}

// Formats local vs latest version text shared by discovery cards and the agent detail summary.
export function formatMarketplaceVersionSummary(
  entry: Pick<MarketplaceAgentEntry, "localVersion" | "latestVersion">,
  t: TFunction,
): string | null {
  if (entry.localVersion && entry.latestVersion) {
    return t("marketplace.versionPair", {
      local: entry.localVersion,
      latest: entry.latestVersion,
    });
  }
  if (entry.localVersion) {
    return t("marketplace.versionLocalLabel", { local: entry.localVersion });
  }
  if (entry.latestVersion) {
    return t("marketplace.versionRemoteLabel", { latest: entry.latestVersion });
  }
  return null;
}

// Filters catalog entries by selected pill category and live fuzzy search query (including localized built-in subtitles).
export function filterMarketplaceEntries(
  entries: readonly MarketplaceAgentEntry[],
  filter: MarketplaceFilterKey,
  rawQuery: string,
  t?: TFunction,
): MarketplaceAgentEntry[] {
  const categoryFiltered = entries.filter((entry) => {
    if (filter === "installed" && !isMarketplaceEntryInstalled(entry)) {
      return false;
    }
    if (filter === "upgradeable" && entry.versionState !== "update_available") {
      return false;
    }
    if (filter === "builtin" && entry.origin !== "builtin") {
      return false;
    }
    if (filter === "external" && entry.origin !== "acp_registry") {
      return false;
    }
    return true;
  });

  return fuzzyFilter(categoryFiltered, rawQuery, (entry) => {
    const localizedSubtitle =
      t && entry.origin === "builtin"
        ? t(PROVIDER_UI_CATALOG[entry.providerKind].subtitleKey)
        : "";
    return `${entry.name} ${entry.id} ${entry.description} ${localizedSubtitle} ${entry.authors.join(" ")}`;
  });
}

// Partitions filtered catalog entries into Native Integrations (always first) and External Ecosystem groups,
// separating direct-installable/installed ACP entries from website-only entries.
export function groupMarketplaceEntries(
  entries: readonly MarketplaceAgentEntry[],
): GroupedMarketplaceEntries {
  const [builtin, external] = partition(
    entries,
    (entry) => entry.origin === "builtin",
  );
  const [externalWebsite, externalDirect] = partition(
    external,
    isMarketplaceWebsiteOnlyInstall,
  );
  return { builtin, external, externalDirect, externalWebsite };
}

// Computes filter pill counts against the full unfiltered catalog so badge numbers stay stable while filtering.
export function computeMarketplaceFilterCounts(
  entries: readonly MarketplaceAgentEntry[],
): Record<MarketplaceFilterKey, number> {
  let installed = 0;
  let upgradeable = 0;
  let builtin = 0;
  let external = 0;
  for (const entry of entries) {
    if (isMarketplaceEntryInstalled(entry)) installed += 1;
    if (entry.versionState === "update_available") upgradeable += 1;
    if (entry.origin === "builtin") builtin += 1;
    else external += 1;
  }
  return {
    all: entries.length,
    installed,
    upgradeable,
    builtin,
    external,
  };
}

// Builds a validated CreateProviderInstanceInput when the user explicitly adds an agent from the Marketplace to Pamu.
export function buildMarketplaceInstanceInput(
  entry: MarketplaceAgentEntry,
): CreateProviderInstanceInput {
  if (entry.origin === "builtin") {
    return {
      providerKind: entry.providerKind,
      displayName: entry.name,
      enabled: true,
      environment: [],
      config: createDefaultProviderConfig(entry.providerKind),
    };
  }

  return {
    providerKind: "acp",
    displayName: entry.name,
    accentColor: DEFAULT_PROVIDER_ACCENT_COLOR.acp,
    enabled: true,
    environment: [],
    config: {
      providerKind: "acp",
      source: "registry",
      agentId: entry.id,
      commandPath: entry.binaryPath ?? null,
      commandArgs: [],
      authMethodId: null,
      distribution: entry.preferredDistribution ?? null,
      customModels: [],
    },
  };
}
