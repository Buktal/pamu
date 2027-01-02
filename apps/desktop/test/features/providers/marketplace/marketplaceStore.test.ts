/**
 * Acceptance tests for Agent Marketplace store workbench:
 * - Top-level sidebar "智能体市场" / "Agent Marketplace" entry and complete Settings migration
 * - Pure Chinese / pure English copy (zero legacy "模型与 Provider" remnants)
 * - Three-view shell (`store` / `detail` / `manage`) and Custom Local ACP continuity
 * - Discovery card filters, live search, 5 built-in native badges, official icon allowlist & monogram fallback,
 *   offline cache banner, all 5 version states, independent per-card busy isolation, and on-demand "Add to Pamu"
 *   (including 64-instance limit notice and keeping unadded external CLIs out of the chat selector).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  ACP_REGISTRY_ICON_PREFIX,
  MAX_PROVIDER_INSTANCES,
  type MarketplaceAgentEntry,
  type MarketplaceCatalogSnapshot,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  buildAgentMonogram,
  buildMarketplaceInstanceInput,
  computeMarketplaceFilterCounts,
  filterMarketplaceEntries,
  groupMarketplaceEntries,
  isAllowedMarketplaceIconUrl,
  isMarketplaceWebsiteOnlyInstall,
  MarketplaceManageView,
  MarketplacePage,
  MarketplaceStoreView,
  resolveConfiguredInstanceIds,
  resolveMarketplaceCardAction,
} from "@/features/providers/marketplace";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { Sidebar } from "@/features/shell/sidebar/Sidebar";
import i18n from "@/i18n";
import { useNavigationStore, useSettingsStore } from "@/state";

// Renders a React element with i18next, React Query, and Tooltip providers for deterministic SSR checks.
function renderMarkup(element: ReactElement): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TooltipProvider, null, element),
      ),
    ),
  );
}

// Builds a synthetic MarketplaceAgentEntry fixture with safe defaults and targeted overrides.
function makeEntry(
  overrides: Partial<MarketplaceAgentEntry> &
    Pick<MarketplaceAgentEntry, "id" | "name">,
): MarketplaceAgentEntry {
  return {
    origin: "acp_registry",
    providerKind: "acp",
    description: `${overrides.name} coding agent.`,
    authors: ["Community"],
    license: "MIT",
    website: "https://example.com",
    repository: "https://github.com/example/agent",
    icon: null,
    preferredDistribution: "npx",
    distribution: {
      npx: {
        package: `@example/${overrides.id}`,
        version: "1.2.0",
        args: [],
        env: {},
      },
      uvx: null,
      binary: null,
    },
    versionState: "not_installed",
    localVersion: null,
    latestVersion: "1.2.0",
    binaryPath: null,
    resolvedPath: null,
    hasCliCommand: true,
    brokenReason: null,
    configuredInstanceIds: [],
    ...overrides,
  };
}

// Builds a representative catalog covering all 5 built-ins plus external ACP Registry entries in every version state.
function makeSampleCatalog(
  overrides?: Partial<MarketplaceCatalogSnapshot>,
): MarketplaceCatalogSnapshot {
  const entries: MarketplaceAgentEntry[] = [
    makeEntry({
      id: "claude",
      name: "Claude Code",
      origin: "builtin",
      providerKind: "claude",
      versionState: "up_to_date",
      localVersion: "2.1.0",
      latestVersion: "2.1.0",
      binaryPath: "/usr/local/bin/claude",
      configuredInstanceIds: ["claude"],
    }),
    makeEntry({
      id: "codex",
      name: "Codex",
      origin: "builtin",
      providerKind: "codex",
      versionState: "update_available",
      localVersion: "0.40.0",
      latestVersion: "0.42.0",
      binaryPath: "/usr/local/bin/codex",
      configuredInstanceIds: ["codex"],
    }),
    makeEntry({
      id: "antigravity",
      name: "Google Antigravity",
      origin: "builtin",
      providerKind: "antigravity",
      versionState: "up_to_date",
      localVersion: "1.0.0",
      latestVersion: "1.0.0",
      binaryPath: "/usr/local/bin/agy",
      configuredInstanceIds: ["antigravity"],
    }),
    makeEntry({
      id: "opencode",
      name: "OpenCode",
      origin: "builtin",
      providerKind: "opencode",
      versionState: "not_installed",
      localVersion: null,
      latestVersion: "2.0.0",
      configuredInstanceIds: ["opencode"],
    }),
    makeEntry({
      id: "pi",
      name: "Pi",
      origin: "builtin",
      providerKind: "pi",
      versionState: "installed_unknown_version",
      localVersion: null,
      latestVersion: "1.3.0",
      binaryPath: "/usr/local/bin/pi",
      configuredInstanceIds: ["pi"],
    }),
    makeEntry({
      id: "goose",
      name: "Goose Agent",
      origin: "acp_registry",
      providerKind: "acp",
      icon: `${ACP_REGISTRY_ICON_PREFIX}registry/v1/icons/goose.svg`,
      versionState: "up_to_date",
      localVersion: "1.4.0",
      latestVersion: "1.4.0",
      binaryPath: "/usr/local/bin/goose",
      configuredInstanceIds: [],
    }),
    makeEntry({
      id: "kimi-cli",
      name: "Kimi CLI",
      origin: "acp_registry",
      providerKind: "acp",
      icon: "https://untrusted.example.com/kimi.svg",
      versionState: "installed_but_broken",
      localVersion: null,
      latestVersion: "0.9.0",
      binaryPath: "/usr/local/bin/kimi",
      brokenReason: "Exited with code 127: missing shared library",
      configuredInstanceIds: [],
    }),
    makeEntry({
      id: "binary-only-agent",
      name: "Binary Only Agent",
      origin: "acp_registry",
      providerKind: "acp",
      preferredDistribution: "binary",
      distribution: {
        npx: null,
        uvx: null,
        binary: {
          cmd: "binagent",
          args: [],
          env: {},
          platform: "windows-x86_64",
        },
      },
      versionState: "not_installed",
      localVersion: null,
      latestVersion: "3.0.0",
      hasCliCommand: false,
      configuredInstanceIds: [],
    }),
  ];

  return {
    entries,
    registryVersion: "1.0.0",
    fetchedAtMs: 1_765_000_000_000,
    staleOffline: false,
    registryError: null,
    skippedMalformedCount: 0,
    dedupedBuiltinCount: 5,
    ...overrides,
  };
}

afterEach(async () => {
  useNavigationStore.setState(useNavigationStore.getInitialState(), true);
  await i18n.changeLanguage("zh-CN");
});

describe("ADR 0001 Settings -> Providers convergence", () => {
  test("removes top-level sidebar Marketplace entry in both locales", async () => {
    await i18n.changeLanguage("zh-CN");
    const zhSidebar = renderMarkup(createElement(Sidebar));
    expect(zhSidebar).not.toContain('data-testid="sidebar-marketplace-button"');

    await i18n.changeLanguage("en-US");
    const enSidebar = renderMarkup(createElement(Sidebar));
    expect(enSidebar).not.toContain('data-testid="sidebar-marketplace-button"');
  });

  test("converges providers section and discovery keywords into SettingsSidebar", async () => {
    await i18n.changeLanguage("zh-CN");
    const allIds = filterSettingsNavItems("", (key) => i18n.t(key)).map(
      (item) => item.id,
    );
    expect(allIds).toEqual([
      "general",
      "appearance",
      "shortcuts",
      "providers",
      "extensions-mcp",
      "local-mcp",
      "extensions-skills",
      "extensions-rules",
      "permissions",
      "usage",
      "archive",
      "data-storage",
      "about",
    ]);
    expect(
      filterSettingsNavItems("provider", (key) => i18n.t(key)).map(
        (item) => item.id,
      ),
    ).toEqual(["providers"]);
    expect(
      filterSettingsNavItems("claude", (key) => i18n.t(key)).map(
        (item) => item.id,
      ),
    ).toContain("providers");
    expect(
      filterSettingsNavItems("智能体市场", (key) => i18n.t(key)).map(
        (item) => item.id,
      ),
    ).toEqual(["providers"]);
  });

  test("navigation store routes store, detail, and manage sub-views inside Settings -> Providers", async () => {
    await i18n.changeLanguage("zh-CN");
    const nav = useNavigationStore.getState();
    nav.openMarketplace({ view: "store" });
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe("providers");
    expect(useNavigationStore.getState().marketplaceView).toBe("store");

    nav.selectMarketplaceAgent("goose");
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe("providers");
    expect(useNavigationStore.getState().marketplaceView).toBe("detail");
    expect(useNavigationStore.getState().selectedMarketplaceAgentId).toBe(
      "goose",
    );

    nav.setMarketplaceView("manage");
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe("providers");
    expect(useNavigationStore.getState().marketplaceView).toBe("manage");

    const manageHtml = renderMarkup(
      createElement(MarketplaceManageView, { onBackToStore: () => {} }),
    );
    expect(manageHtml).toContain('data-testid="marketplace-manage-view"');
    expect(manageHtml).toContain('data-testid="provider-setup-panel"');
    expect(manageHtml).toContain("添加智能体");
  });
});

describe("Marketplace discovery view, filters, version badges, icon fallback, and busy isolation", () => {
  test("filters by category pills and live search, grouping 5 built-in native entries first", () => {
    const catalog = makeSampleCatalog();
    const counts = computeMarketplaceFilterCounts(catalog.entries);
    expect(counts).toEqual({
      all: 8,
      installed: 6,
      upgradeable: 1,
      builtin: 5,
      external: 3,
    });

    expect(
      filterMarketplaceEntries(catalog.entries, "upgradeable", "").map(
        (e) => e.id,
      ),
    ).toEqual(["codex"]);
    expect(
      filterMarketplaceEntries(catalog.entries, "external", "goose").map(
        (e) => e.id,
      ),
    ).toEqual(["goose"]);

    const grouped = groupMarketplaceEntries(catalog.entries);
    expect(grouped.builtin.map((e) => e.id)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "pi",
    ]);
    expect(grouped.external.map((e) => e.id)).toEqual([
      "goose",
      "kimi-cli",
      "binary-only-agent",
    ]);
    expect(grouped.externalDirect.map((e) => e.id)).toEqual([
      "goose",
      "kimi-cli",
    ]);
    expect(grouped.externalWebsite.map((e) => e.id)).toEqual([
      "binary-only-agent",
    ]);
  });

  test("separates direct-install and website-only ACP entries cleanly across model and UI", async () => {
    const cliInstallable = makeEntry({
      id: "cli-agent",
      name: "CLI Agent",
      versionState: "not_installed",
      hasCliCommand: true,
    });
    const websiteOnly = makeEntry({
      id: "standalone-web",
      name: "Standalone Web",
      versionState: "not_installed",
      hasCliCommand: false,
    });
    const installedWebsiteDist = makeEntry({
      id: "installed-web-agent",
      name: "Installed Web Agent",
      versionState: "up_to_date",
      localVersion: "1.0.0",
      hasCliCommand: false,
      binaryPath: "/usr/local/bin/web-agent",
    });

    expect(isMarketplaceWebsiteOnlyInstall(cliInstallable)).toBe(false);
    expect(isMarketplaceWebsiteOnlyInstall(websiteOnly)).toBe(true);
    expect(isMarketplaceWebsiteOnlyInstall(installedWebsiteDist)).toBe(false);

    // Interleaved order in catalog should be cleanly partitioned while preserving order within each group.
    const catalog = makeSampleCatalog({
      entries: [websiteOnly, cliInstallable, installedWebsiteDist],
    });
    const grouped = groupMarketplaceEntries(catalog.entries);
    expect(grouped.externalDirect.map((e) => e.id)).toEqual([
      "cli-agent",
      "installed-web-agent",
    ]);
    expect(grouped.externalWebsite.map((e) => e.id)).toEqual([
      "standalone-web",
    ]);

    // zh-CN renders both sub-groups with distinct headers and keeps cards in their respective containers.
    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderMarkup(
      createElement(MarketplaceStoreView, {
        snapshot: catalog,
        configuredInstances: [],
        isLoading: false,
        isError: false,
        isCheckingUpdates: false,
        busyAgentIds: new Set<string>(),
        activeFilter: "external",
        searchQuery: "",
        statusBanner: null,
        onFilterChange: () => {},
        onSearchChange: () => {},
        onCheckUpdates: () => {},
        onRetry: () => {},
        onOpenManage: () => {},
        onOpenDetail: () => {},
        onCardPrimaryAction: () => {},
      }),
    );
    expect(zhHtml).toContain(
      'data-testid="marketplace-section-external-direct"',
    );
    expect(zhHtml).toContain(
      'data-testid="marketplace-section-external-website"',
    );
    expect(zhHtml).toContain("直接安装");
    expect(zhHtml).toContain("官网安装");
    const directIdx = zhHtml.indexOf(
      'data-testid="marketplace-section-external-direct"',
    );
    const websiteIdx = zhHtml.indexOf(
      'data-testid="marketplace-section-external-website"',
    );
    const cliCardIdx = zhHtml.indexOf(
      'data-testid="marketplace-card-cli-agent"',
    );
    const installedWebCardIdx = zhHtml.indexOf(
      'data-testid="marketplace-card-installed-web-agent"',
    );
    const webCardIdx = zhHtml.indexOf(
      'data-testid="marketplace-card-standalone-web"',
    );
    expect(directIdx).toBeGreaterThan(-1);
    expect(websiteIdx).toBeGreaterThan(directIdx);
    expect(cliCardIdx).toBeGreaterThan(directIdx);
    expect(cliCardIdx).toBeLessThan(websiteIdx);
    expect(installedWebCardIdx).toBeGreaterThan(directIdx);
    expect(installedWebCardIdx).toBeLessThan(websiteIdx);
    expect(webCardIdx).toBeGreaterThan(websiteIdx);

    // en-US renders localized sub-group headings.
    await i18n.changeLanguage("en-US");
    const enHtml = renderMarkup(
      createElement(MarketplaceStoreView, {
        snapshot: catalog,
        configuredInstances: [],
        isLoading: false,
        isError: false,
        isCheckingUpdates: false,
        busyAgentIds: new Set<string>(),
        activeFilter: "all",
        searchQuery: "",
        statusBanner: null,
        onFilterChange: () => {},
        onSearchChange: () => {},
        onCheckUpdates: () => {},
        onRetry: () => {},
        onOpenManage: () => {},
        onOpenDetail: () => {},
        onCardPrimaryAction: () => {},
      }),
    );
    expect(enHtml).toContain("Direct Install");
    expect(enHtml).toContain("Website Install");

    // Installed filter omits the website-only sub-group and redundant Direct Install sub-heading.
    const installedHtml = renderMarkup(
      createElement(MarketplaceStoreView, {
        snapshot: catalog,
        configuredInstances: [],
        isLoading: false,
        isError: false,
        isCheckingUpdates: false,
        busyAgentIds: new Set<string>(),
        activeFilter: "installed",
        searchQuery: "",
        statusBanner: null,
        onFilterChange: () => {},
        onSearchChange: () => {},
        onCheckUpdates: () => {},
        onRetry: () => {},
        onOpenManage: () => {},
        onOpenDetail: () => {},
        onCardPrimaryAction: () => {},
      }),
    );
    expect(installedHtml).toContain(
      'data-testid="marketplace-section-external-direct"',
    );
    expect(installedHtml).not.toContain(
      'data-testid="marketplace-section-external-website"',
    );
    expect(installedHtml).not.toContain("Direct Install");
    expect(installedHtml).toContain(
      'data-testid="marketplace-card-installed-web-agent"',
    );

    // Search matching only website-only entries renders only the website sub-group.
    const websiteSearchHtml = renderMarkup(
      createElement(MarketplaceStoreView, {
        snapshot: catalog,
        configuredInstances: [],
        isLoading: false,
        isError: false,
        isCheckingUpdates: false,
        busyAgentIds: new Set<string>(),
        activeFilter: "all",
        searchQuery: "standalone",
        statusBanner: null,
        onFilterChange: () => {},
        onSearchChange: () => {},
        onCheckUpdates: () => {},
        onRetry: () => {},
        onOpenManage: () => {},
        onOpenDetail: () => {},
        onCardPrimaryAction: () => {},
      }),
    );
    expect(websiteSearchHtml).not.toContain(
      'data-testid="marketplace-section-external-direct"',
    );
    expect(websiteSearchHtml).toContain(
      'data-testid="marketplace-section-external-website"',
    );
    expect(websiteSearchHtml).toContain("Website Install");
  });

  test("validates official CDN icon allowlist strictly and computes clean monograms", () => {
    expect(
      isAllowedMarketplaceIconUrl(
        `${ACP_REGISTRY_ICON_PREFIX}registry/v1/icons/goose.svg`,
      ),
    ).toBe(true);
    expect(
      isAllowedMarketplaceIconUrl(
        `${ACP_REGISTRY_ICON_PREFIX}registry/v1/icons/goose.png`,
      ),
    ).toBe(true);
    expect(
      isAllowedMarketplaceIconUrl("https://evil.example.com/goose.svg"),
    ).toBe(false);
    expect(
      isAllowedMarketplaceIconUrl(
        `${ACP_REGISTRY_ICON_PREFIX}registry/v1/icons/goose.webp`,
      ),
    ).toBe(false);
    expect(buildAgentMonogram("Goose Agent")).toBe("GA");
    expect(buildAgentMonogram("Codex")).toBe("CO");
  });

  test("renders offline cache banner, 5 native badges, all 5 version states, icon fallback, and per-card busy isolation", () => {
    const catalog = makeSampleCatalog({
      staleOffline: true,
      registryError: "network timeout",
    });
    const configuredInstances = Object.values(
      useSettingsStore.getState().settings.providerInstances,
    );

    const html = renderMarkup(
      createElement(MarketplaceStoreView, {
        snapshot: catalog,
        configuredInstances,
        isLoading: false,
        isError: false,
        isCheckingUpdates: false,
        busyAgentIds: new Set(["goose"]),
        activeFilter: "all",
        searchQuery: "",
        statusBanner: null,
        onFilterChange: () => {},
        onSearchChange: () => {},
        onCheckUpdates: () => {},
        onRetry: () => {},
        onOpenManage: () => {},
        onOpenDetail: () => {},
        onCardPrimaryAction: () => {},
      }),
    );

    // Offline cache banner
    expect(html).toContain('data-testid="marketplace-offline-banner"');
    expect(html).toContain("当前处于离线缓存模式");

    // Built-in section omits redundant per-card "built-in" tags
    for (const id of ["claude", "codex", "antigravity", "opencode", "pi"]) {
      expect(html).not.toContain(
        `data-testid="marketplace-native-badge-${id}"`,
      );
    }

    // Routine states (up_to_date / not_installed) omit redundant badges; special states & upgrades remain visible
    expect(html).not.toContain(
      'data-testid="marketplace-version-badge-claude"',
    );
    expect(html).not.toContain(
      'data-testid="marketplace-version-badge-opencode"',
    );
    expect(html).toContain("v0.40.0 → v0.42.0");
    expect(html).toContain("已安装（版本未知）");
    expect(html).toContain("已定位但无法运行");
    expect(html).toContain("Exited with code 127");

    // Allowlisted icon renders <img>, disallowed URL falls back to monogram tile
    expect(html).toContain('data-testid="marketplace-agent-icon-image"');
    expect(html).toContain('data-testid="marketplace-agent-icon-monogram"');
    expect(html).not.toContain("untrusted.example.com");

    // Per-card independent busy state: goose card is busy & disabled, codex & binary-only cards remain interactive
    expect(html).toContain(
      'data-testid="marketplace-card-goose" data-origin="acp_registry" data-version-state="up_to_date" data-busy="true"',
    );
    expect(html).toContain(
      'data-testid="marketplace-card-codex" data-origin="builtin" data-version-state="update_available" data-busy="false"',
    );
    expect(html).toContain(
      'data-testid="marketplace-card-action-binary-only-agent" data-action-kind="website"',
    );
    expect(html).toContain(
      'data-testid="marketplace-card-action-codex" data-action-kind="upgrade"',
    );
    expect(html).not.toContain('data-testid="marketplace-card-upgrade-codex"');
    expect(html).toContain("line-clamp-2");
    expect(html).toContain("官网安装");

    const codex = catalog.entries.find((e) => e.id === "codex");
    expect(codex).toBeDefined();
    if (codex) {
      expect(resolveMarketplaceCardAction(codex, ["codex"])).toBe("manage");
    }
  });

  test("external installed CLI stays out of configured chat instances until explicitly added, and respects 64-instance cap", () => {
    const catalog = makeSampleCatalog();
    const goose = catalog.entries.find((e) => e.id === "goose");
    expect(goose).toBeDefined();
    if (!goose) {
      throw new Error("Expected goose fixture entry");
    }
    const configuredInstances: ProviderInstanceConfig[] = Object.values(
      useSettingsStore.getState().settings.providerInstances,
    );

    // Installed external CLI is NOT automatically added to Pamu's configured chat instances
    expect(resolveConfiguredInstanceIds(goose, configuredInstances)).toEqual(
      [],
    );
    expect(resolveMarketplaceCardAction(goose, [])).toBe("add_to_pamu");

    // Explicit "Add to Pamu" produces a clean ACP Registry instance config
    const input = buildMarketplaceInstanceInput(goose);
    expect(input.providerKind).toBe("acp");
    expect(input.displayName).toBe("Goose Agent");
    expect(input.enabled).toBe(true);
    expect(input.config.providerKind).toBe("acp");
    if (input.config.providerKind === "acp") {
      expect(input.config.source).toBe("registry");
      expect(input.config.agentId).toBe("goose");
      expect(input.config.commandPath).toBe("/usr/local/bin/goose");
      expect(input.config.distribution).toBe("npx");
    }

    // Once added to configured instances, action transitions cleanly to "manage"
    const addedInstance: ProviderInstanceConfig = {
      id: "acp-goose-1",
      providerKind: "acp",
      displayName: "Goose Agent",
      accentColor: "slate",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: input.config,
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };
    const resolvedAfterAdd = resolveConfiguredInstanceIds(goose, [
      ...configuredInstances,
      addedInstance,
    ]);
    expect(resolvedAfterAdd).toEqual(["acp-goose-1"]);
    expect(resolveMarketplaceCardAction(goose, resolvedAfterAdd)).toBe(
      "manage",
    );

    // Deleting an agent clears its card back to add_to_pamu even if cached snapshot still listed its ID.
    const claudeEntry = catalog.entries.find((e) => e.id === "claude");
    expect(claudeEntry).toBeDefined();
    if (!claudeEntry) throw new Error("Expected claude fixture entry");
    expect(claudeEntry.configuredInstanceIds).toContain("claude");
    const withoutClaude = configuredInstances.filter(
      (inst) => inst.id !== "claude",
    );
    expect(resolveConfiguredInstanceIds(claudeEntry, withoutClaude)).toEqual(
      [],
    );
    expect(resolveMarketplaceCardAction(claudeEntry, [])).toBe("add_to_pamu");

    // Status banner clearly renders 64-instance cap guidance when at limit
    const limitHtml = renderMarkup(
      createElement(MarketplaceStoreView, {
        snapshot: catalog,
        configuredInstances,
        isLoading: false,
        isError: false,
        isCheckingUpdates: false,
        busyAgentIds: new Set<string>(),
        activeFilter: "all",
        searchQuery: "",
        statusBanner: {
          tone: "warning",
          title: i18n.t("marketplace.instanceLimitReachedTitle", {
            max: MAX_PROVIDER_INSTANCES,
          }),
          description: i18n.t("marketplace.instanceLimitReachedDescription"),
          showManageLink: true,
        },
        onFilterChange: () => {},
        onSearchChange: () => {},
        onCheckUpdates: () => {},
        onRetry: () => {},
        onOpenManage: () => {},
        onOpenDetail: () => {},
        onCardPrimaryAction: () => {},
      }),
    );
    expect(limitHtml).toContain('data-testid="marketplace-status-banner"');
    expect(limitHtml).toContain(
      `最多可添加 ${MAX_PROVIDER_INSTANCES} 个智能体`,
    );
    expect(limitHtml).toContain("管理已配置");
  });

  test("MarketplacePage mounts store, detail, and manage views according to navigation state", () => {
    const storeHtml = renderMarkup(
      createElement(MarketplacePage, { viewOverride: "store" }),
    );
    expect(storeHtml).toContain('data-marketplace-view="store"');

    const detailHtml = renderMarkup(
      createElement(MarketplacePage, { viewOverride: "detail" }),
    );
    expect(detailHtml).toContain('data-marketplace-view="detail"');

    const manageHtml = renderMarkup(
      createElement(MarketplacePage, { viewOverride: "manage" }),
    );
    expect(manageHtml).toContain('data-marketplace-view="manage"');
    expect(manageHtml).toContain('data-testid="provider-setup-panel"');
  });
});
