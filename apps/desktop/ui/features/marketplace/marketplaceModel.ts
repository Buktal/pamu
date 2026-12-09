/**
 * Pure domain view-model helpers for the Agent Marketplace:
 * filter pills, live search, Native vs External grouping, strict official CDN icon validation
 * (mirroring Rust source of truth `core/runtime/src/marketplace/validate.rs`),
 * version-state presentation, card action state machine, and default instance input builder.
 */
import {
  ACP_REGISTRY_ICON_PREFIX,
  type CreateProviderInstanceInput,
  type InstallSourceKind,
  type MarketplaceAgentEntry,
  type MarketplaceVersionState,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { createDefaultDriverConfig } from "@/features/providers";
import type { TranslationKey } from "@/i18n";

export type MarketplaceFilterKey =
  | "all"
  | "installed"
  | "upgradeable"
  | "builtin"
  | "external";

export type MarketplaceCardPrimaryAction =
  | "install"
  | "upgrade"
  | "website"
  | "add_to_pamu"
  | "manage";

export interface MarketplaceVersionBadgeSpec {
  labelKey: TranslationKey;
  toneClass: string;
  dotClass: string;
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

// Resolves configured Pamu instance IDs associated with a catalog entry by merging backend IDs with live store configs.
export function resolveConfiguredInstanceIds(
  entry: MarketplaceAgentEntry,
  configuredInstances: readonly ProviderInstanceConfig[],
): string[] {
  const ids = new Set<string>(entry.configuredInstanceIds);
  for (const instance of configuredInstances) {
    if (entry.origin === "builtin") {
      if (instance.driver === entry.driver) {
        ids.add(instance.id);
      }
    } else if (
      instance.config.driver === "acp" &&
      instance.config.source === "registry" &&
      instance.config.agentId === entry.id
    ) {
      ids.add(instance.id);
    }
  }
  return [...ids];
}

// Computes the single deterministic primary action for a discovery card based on local state, recommendation, and Pamu membership.
export function resolveMarketplaceCardAction(
  entry: MarketplaceAgentEntry,
  configuredInstanceIds: readonly string[],
): MarketplaceCardPrimaryAction {
  const hasInstance = configuredInstanceIds.length > 0;
  if (entry.versionState === "not_installed") {
    return entry.recommendedAction === "website_only" ? "website" : "install";
  }
  if (entry.versionState === "update_available") {
    return "upgrade";
  }
  if (hasInstance) {
    return "manage";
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
        toneClass: "bg-success-surface text-success-surface-foreground",
        dotClass: "bg-success",
      };
    case "update_available":
      return {
        labelKey: "marketplace.versionUpdateAvailable",
        toneClass: "bg-info-surface text-info-surface-foreground",
        dotClass: "bg-info",
      };
    case "installed_unknown_version":
      return {
        labelKey: "marketplace.versionUnknown",
        toneClass: "bg-surface text-muted-foreground",
        dotClass: "bg-muted-foreground",
      };
    case "installed_but_broken":
      return {
        labelKey: "marketplace.versionBroken",
        toneClass: "bg-destructive-surface text-destructive-surface-foreground",
        dotClass: "bg-destructive",
      };
    case "not_installed":
      return {
        labelKey: "marketplace.versionNotInstalled",
        toneClass: "bg-surface text-subtle-foreground",
        dotClass: "bg-subtle-foreground",
      };
  }
}

// Maps an InstallSourceKind enum value to its localized label key.
export function installSourceLabelKey(
  source: InstallSourceKind,
): TranslationKey {
  switch (source) {
    case "npm_global":
      return "marketplace.sourceNpm";
    case "pnpm_global":
      return "marketplace.sourcePnpm";
    case "bun_global":
      return "marketplace.sourceBun";
    case "homebrew_formula":
    case "homebrew_cask":
      return "marketplace.sourceHomebrew";
    case "uv_tool":
      return "marketplace.sourceUvTool";
    case "cli_self_update":
      return "marketplace.sourceNativeInstaller";
    case "manual_external":
      return "marketplace.sourceManual";
    case "not_installed":
      return "marketplace.sourceUnknown";
  }
}

// Filters catalog entries by selected pill category and live search query (name, id, description, authors, source).
export function filterMarketplaceEntries(
  entries: readonly MarketplaceAgentEntry[],
  filter: MarketplaceFilterKey,
  rawQuery: string,
): MarketplaceAgentEntry[] {
  const query = rawQuery.trim().toLowerCase();
  return entries.filter((entry) => {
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
    if (query.length === 0) return true;
    return (
      entry.name.toLowerCase().includes(query) ||
      entry.id.toLowerCase().includes(query) ||
      entry.description.toLowerCase().includes(query) ||
      entry.authors.some((author) => author.toLowerCase().includes(query))
    );
  });
}

// Partitions filtered catalog entries into Native Integrations (always first) and External Ecosystem groups.
export function groupMarketplaceEntries(
  entries: readonly MarketplaceAgentEntry[],
): {
  builtin: MarketplaceAgentEntry[];
  external: MarketplaceAgentEntry[];
} {
  const builtin: MarketplaceAgentEntry[] = [];
  const external: MarketplaceAgentEntry[] = [];
  for (const entry of entries) {
    if (entry.origin === "builtin") {
      builtin.push(entry);
    } else {
      external.push(entry);
    }
  }
  return { builtin, external };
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
      driver: entry.driver,
      displayName: entry.name,
      enabled: true,
      environment: [],
      config: createDefaultDriverConfig(entry.driver),
    };
  }

  return {
    driver: "acp",
    displayName: entry.name,
    accentColor: "slate",
    enabled: true,
    environment: [],
    config: {
      driver: "acp",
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
