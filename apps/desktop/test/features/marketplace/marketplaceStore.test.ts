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
  MarketplaceManageView,
  MarketplacePage,
  MarketplaceStoreView,
  resolveConfiguredInstanceIds,
  resolveMarketplaceCardAction,
} from "@/features/marketplace";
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
    driver: "acp",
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
    source: "not_installed",
    recommendedAction: "install",
    canUninstallAutomatically: false,
    conflicts: {
      hasConflict: false,
      locations: [],
      truncated: false,
      shadowedAfterUpgrade: false,
    },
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
      driver: "claude",
      versionState: "up_to_date",
      localVersion: "2.1.0",
      latestVersion: "2.1.0",
      binaryPath: "/usr/local/bin/claude",
      source: "cli_self_update",
      recommendedAction: "upgrade",
      configuredInstanceIds: ["claude"],
    }),
    makeEntry({
      id: "codex",
      name: "Codex",
      origin: "builtin",
      driver: "codex",
      versionState: "update_available",
      localVersion: "0.40.0",
      latestVersion: "0.42.0",
      binaryPath: "/usr/local/bin/codex",
      source: "npm_global",
      recommendedAction: "upgrade",
      configuredInstanceIds: ["codex"],
    }),
    makeEntry({
      id: "antigravity",
      name: "Google Antigravity",
      origin: "builtin",
      driver: "antigravity",
      versionState: "up_to_date",
      localVersion: "1.0.0",
      latestVersion: "1.0.0",
      binaryPath: "/usr/local/bin/agy",
      source: "cli_self_update",
      recommendedAction: "upgrade",
      configuredInstanceIds: ["antigravity"],
    }),
    makeEntry({
      id: "opencode",
      name: "OpenCode",
      origin: "builtin",
      driver: "opencode",
      versionState: "not_installed",
      localVersion: null,
      latestVersion: "2.0.0",
      recommendedAction: "install",
      configuredInstanceIds: ["opencode"],
    }),
    makeEntry({
      id: "pi",
      name: "Pi",
      origin: "builtin",
      driver: "pi",
      versionState: "installed_unknown_version",
      localVersion: null,
      latestVersion: "1.3.0",
      binaryPath: "/usr/local/bin/pi",
      source: "npm_global",
      recommendedAction: "upgrade",
      configuredInstanceIds: ["pi"],
    }),
    makeEntry({
      id: "goose",
      name: "Goose Agent",
      origin: "acp_registry",
      driver: "acp",
      icon: `${ACP_REGISTRY_ICON_PREFIX}registry/v1/icons/goose.svg`,
      versionState: "up_to_date",
      localVersion: "1.4.0",
      latestVersion: "1.4.0",
      binaryPath: "/usr/local/bin/goose",
      source: "npm_global",
      recommendedAction: "upgrade",
      configuredInstanceIds: [],
    }),
    makeEntry({
      id: "kimi-cli",
      name: "Kimi CLI",
      origin: "acp_registry",
      driver: "acp",
      icon: "https://untrusted.example.com/kimi.svg",
      versionState: "installed_but_broken",
      localVersion: null,
      latestVersion: "0.9.0",
      binaryPath: "/usr/local/bin/kimi",
      source: "uv_tool",
      recommendedAction: "upgrade",
      brokenReason: "Exited with code 127: missing shared library",
      conflicts: {
        hasConflict: true,
        locations: [
          {
            path: "/usr/local/bin/kimi",
            resolvedPath: "/usr/local/bin/kimi",
            source: "uv_tool",
            isPathDefault: true,
          },
          {
            path: "/opt/bin/kimi",
            resolvedPath: "/opt/bin/kimi",
            source: "manual_external",
            isPathDefault: false,
          },
        ],
        truncated: false,
        shadowedAfterUpgrade: false,
      },
      configuredInstanceIds: [],
    }),
    makeEntry({
      id: "binary-only-agent",
      name: "Binary Only Agent",
      origin: "acp_registry",
      driver: "acp",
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
      recommendedAction: "website_only",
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
  useNavigationStore.getState().reset();
  await i18n.changeLanguage("zh-CN");
});

describe("Sidebar Agent Marketplace entry & Settings migration", () => {
  test("renders top-level sidebar Agent Marketplace entry in pure Chinese and pure English", async () => {
    await i18n.changeLanguage("zh-CN");
    const zhSidebar = renderMarkup(createElement(Sidebar));
    expect(zhSidebar).toContain('data-testid="sidebar-marketplace-button"');
    expect(zhSidebar).toContain("智能体市场");
    expect(zhSidebar).not.toContain("模型与 Provider");

    await i18n.changeLanguage("en-US");
    const enSidebar = renderMarkup(createElement(Sidebar));
    expect(enSidebar).toContain('data-testid="sidebar-marketplace-button"');
    expect(enSidebar).toContain("Agent Marketplace");
  });

  test("removes legacy providers section and keywords completely from SettingsSidebar", async () => {
    await i18n.changeLanguage("zh-CN");
    const allIds = filterSettingsNavItems("", (key) => i18n.t(key)).map(
      (item) => item.id,
    );
    expect(allIds).toEqual([
      "general",
      "appearance",
      "shortcuts",
      "extensions-mcp",
      "extensions-rules-skills",
      "usage",
      "archive",
      "data-storage",
      "about",
    ]);
    expect(
      filterSettingsNavItems("provider", (key) => i18n.t(key)),
    ).toHaveLength(0);
    expect(filterSettingsNavItems("claude", (key) => i18n.t(key))).toHaveLength(
      0,
    );
    expect(
      filterSettingsNavItems("模型与 Provider", (key) => i18n.t(key)),
    ).toHaveLength(0);
  });

  test("navigation store switches cleanly across store, detail, and manage views", () => {
    const nav = useNavigationStore.getState();
    nav.openMarketplace({ view: "store" });
    expect(useNavigationStore.getState().activeView).toBe("marketplace");
    expect(useNavigationStore.getState().marketplaceView).toBe("store");

    nav.selectMarketplaceAgent("goose");
    expect(useNavigationStore.getState().marketplaceView).toBe("detail");
    expect(useNavigationStore.getState().selectedMarketplaceAgentId).toBe(
      "goose",
    );

    nav.setMarketplaceView("manage");
    expect(useNavigationStore.getState().marketplaceView).toBe("manage");

    const manageHtml = renderMarkup(
      createElement(MarketplaceManageView, { onBackToStore: () => {} }),
    );
    expect(manageHtml).toContain('data-testid="marketplace-manage-view"');
    expect(manageHtml).toContain('data-testid="provider-setup-panel"');
    expect(manageHtml).toContain("添加实例 / 自定义本地 ACP");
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

    // 5 built-in native badges
    for (const id of ["claude", "codex", "antigravity", "opencode", "pi"]) {
      expect(html).toContain(`data-testid="marketplace-native-badge-${id}"`);
    }

    // All 5 version states represented honestly
    expect(html).toContain("已是最新");
    expect(html).toContain("可升级");
    expect(html).toContain("已安装（版本未知）");
    expect(html).toContain("已定位但无法运行");
    expect(html).toContain("未安装");
    expect(html).toContain("Exited with code 127");
    expect(html).toContain('data-testid="marketplace-conflict-badge-kimi-cli"');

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
    expect(html).toContain("官网安装");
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
    expect(input.driver).toBe("acp");
    expect(input.displayName).toBe("Goose Agent");
    expect(input.enabled).toBe(true);
    expect(input.config.driver).toBe("acp");
    if (input.config.driver === "acp") {
      expect(input.config.source).toBe("registry");
      expect(input.config.agentId).toBe("goose");
      expect(input.config.commandPath).toBe("/usr/local/bin/goose");
      expect(input.config.distribution).toBe("npx");
    }

    // Once added to configured instances, action transitions cleanly to "manage"
    const addedInstance: ProviderInstanceConfig = {
      id: "acp-goose-1",
      driver: "acp",
      displayName: "Goose Agent",
      accentColor: "slate",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: input.config,
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    };
    const resolvedAfterAdd = resolveConfiguredInstanceIds(goose, [
      ...configuredInstances,
      addedInstance,
    ]);
    expect(resolvedAfterAdd).toEqual(["acp-goose-1"]);
    expect(resolveMarketplaceCardAction(goose, resolvedAfterAdd)).toBe(
      "manage",
    );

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
      `已达到最大实例数量上限（${MAX_PROVIDER_INSTANCES} 个）`,
    );
    expect(limitHtml).toContain("前往实例管理");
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
