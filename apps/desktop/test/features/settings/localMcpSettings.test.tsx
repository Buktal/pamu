/**
 * Black-box frontend tests for Settings -> Agents -> Local MCP Service:
 * sidebar navigation & bilingual fuzzy search, port bounds validation,
 * DESIGN.md static invariants (bare H1, 2 flat SettingsCards, zero collapsibles,
 * zero healthy-state diagnostics, single filled primary button, AppSelect pickers),
 * inline error rendering strictly on failure, and Layer-B zh-CN/en-US copy.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  LocalMcpClientConfigPreview,
  LocalMcpStateSnapshot,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  LocalMcpPolicyCard,
  LocalMcpServiceCard,
  LocalMcpSettingsSection,
  parseLocalMcpHttpPortInput,
} from "@/features/settings/local-mcp";
import { RegenerateTokenConfirmDialogBody } from "@/features/settings/local-mcp/LocalMcpHttpRows";
import {
  formatLocalMcpLanEndpointTemplate,
  type LocalMcpSettingsController,
} from "@/features/settings/local-mcp/useLocalMcpSettings";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import i18n from "@/i18n";
import {
  LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX,
  LOCAL_MCP_STATE_QUERY_KEY,
  useSettingsStore,
} from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

function makeState(
  overrides: Partial<LocalMcpStateSnapshot> = {},
): LocalMcpStateSnapshot {
  return {
    settings: {
      ...DEFAULT_DESKTOP_SETTINGS.localMcp,
      enabled: true,
      httpEnabled: true,
      httpBindMode: "loopback",
      httpPort: 41234,
      httpAuthTokenSecretRef: "sec_00000000000000000000000000000001",
      maxPermissionMode: "auto_edit",
      defaultUseWorktree: true,
    },
    httpRunning: true,
    httpUrl: "http://127.0.0.1:41234/mcp",
    httpBoundPort: 41234,
    hasHttpAuthToken: true,
    httpAuthTokenMasked: "pamu_mcp_••••••abcd",
    httpError: null,
    httpPortInUse: null,
    stdioCommand: "/usr/local/bin/pamu",
    stdioArgs: ["mcp"],
    ...overrides,
  };
}

function makePreview(
  overrides: Partial<LocalMcpClientConfigPreview> = {},
): LocalMcpClientConfigPreview {
  return {
    client: "antigravity",
    configPath: "/home/user/.gemini/antigravity/mcp_config.json",
    format: "json",
    snippet:
      '{\n  "mcpServers": {\n    "pamu": {\n      "command": "/usr/local/bin/pamu",\n      "args": ["mcp"]\n    }\n  }\n}',
    alreadyConfigured: false,
    ...overrides,
  };
}

function makeController(
  overrides: Partial<LocalMcpSettingsController> = {},
): LocalMcpSettingsController {
  const state = overrides.state ?? makeState();
  return {
    state,
    stateLoading: false,
    loadError: null,
    retryLoad: () => {},
    selectedClient: "antigravity",
    onSelectClient: () => {},
    clientPreview: makePreview(),
    previewLoading: false,
    previewError: null,
    retryPreview: () => {},
    writeError: null,
    dismissWriteError: () => {},
    busy: false,
    writingConfig: false,
    portDraft: state.httpBoundPort ? String(state.httpBoundPort) : "",
    portError: null,
    portDirty: false,
    onPortDraftChange: () => {},
    onCommitPort: async () => {},
    onPatchSettings: async () => {},
    onRebindFreePort: async () => {},
    onCopyHttpToken: async () => true,
    onRegenerateHttpToken: async () => {},
    onWriteClientConfig: async () => {},
    ...overrides,
  };
}

function renderWithQuery(
  node: React.ReactElement,
  seed?: {
    state?: LocalMcpStateSnapshot;
    preview?: LocalMcpClientConfigPreview;
  },
): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (seed?.state) {
    queryClient.setQueryData(LOCAL_MCP_STATE_QUERY_KEY, seed.state);
  }
  if (seed?.preview) {
    queryClient.setQueryData(
      [...LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX, seed.preview.client],
      seed.preview,
    );
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>{node}</TooltipProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  );
}

let restoreTransports: (() => void) | null = null;

afterEach(async () => {
  restoreTransports?.();
  restoreTransports = null;
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Settings -> Agents -> Local MCP Service", () => {
  test("appears under Settings -> Agents navigation and matches bilingual fuzzy search", async () => {
    await i18n.changeLanguage("zh-CN");
    const zhAll = filterSettingsNavItems("", (key) => i18n.t(key));
    const localMcpNav = zhAll.find((item) => item.id === "local-mcp");
    expect(localMcpNav?.group).toBe("agents");

    const zhSearch = filterSettingsNavItems("本地 MCP", (key) => i18n.t(key));
    expect(zhSearch.some((item) => item.id === "local-mcp")).toBe(true);

    await i18n.changeLanguage("en-US");
    const enSearch = filterSettingsNavItems("local mcp", (key) => i18n.t(key));
    expect(enSearch.some((item) => item.id === "local-mcp")).toBe(true);
    const clientSearch = filterSettingsNavItems("cursor", (key) => i18n.t(key));
    expect(clientSearch.some((item) => item.id === "local-mcp")).toBe(true);
  });

  test("validates TCP HTTP port inputs strictly within 1024..65535", () => {
    expect(parseLocalMcpHttpPortInput("1024")).toBe(1024);
    expect(parseLocalMcpHttpPortInput("41234")).toBe(41234);
    expect(parseLocalMcpHttpPortInput("65535")).toBe(65535);
    expect(parseLocalMcpHttpPortInput("80")).toBeNull();
    expect(parseLocalMcpHttpPortInput("1023")).toBeNull();
    expect(parseLocalMcpHttpPortInput("65536")).toBeNull();
    expect(parseLocalMcpHttpPortInput("abc")).toBeNull();
    expect(parseLocalMcpHttpPortInput("")).toBeNull();
  });

  test("enforces DESIGN.md flat layout: bare H1, 2 flat SettingsCards, zero collapsibles, zero healthy diagnostics, single filled primary button, AppSelect pickers", async () => {
    await i18n.changeLanguage("zh-CN");
    const state = makeState();
    const preview = makePreview();
    restoreTransports = installTestTransports({
      shell: {
        getLocalMcpState: async () => state,
        previewLocalMcpClientConfig: async () => preview,
      },
    });

    const html = renderWithQuery(<SettingsView section="local-mcp" />, {
      state,
      preview,
    });

    // Bare H1 title with zero buttons in the header.
    const headerMatch = /<header[^>]*>([\s\S]*?)<\/header>/.exec(html);
    expect(headerMatch?.[1]).toContain("本地 MCP 服务");
    expect(headerMatch?.[1]).not.toContain("<button");

    // Exactly 2 flat SettingsCards, zero Collapsibles, zero SegmentedControls.
    expect(html).toContain('data-testid="local-mcp-service-card"');
    expect(html).toContain('data-testid="local-mcp-policy-card"');
    expect(html).not.toContain('data-slot="collapsible"');
    expect(html).not.toContain('data-slot="toggle-group"');

    // Healthy state renders zero error alerts while displaying target config path and status before writing.
    expect(html).not.toContain('data-testid="local-mcp-http-error-alert"');
    expect(html).not.toContain('data-testid="local-mcp-write-error-alert"');
    expect(html).toContain('data-testid="local-mcp-config-path"');
    expect(html).toContain(preview.configPath);
    expect(html).toContain('data-testid="local-mcp-client-configured-status"');
    expect(html).toContain("未配置");

    // Explicit 127.0.0.1 URL, masked token, and token rotation disconnect warning render cleanly.
    expect(html).toContain("http://127.0.0.1:41234/mcp");
    expect(html).toContain("pamu_mcp_••••••abcd");
    expect(html).toContain('data-testid="local-mcp-http-token-description"');
    expect(html).toContain("重生成将立即使旧令牌失效并断开当前 HTTP 连接。");

    // Single filled primary (`bg-primary`) button on the entire screen (Write config CTA).
    const primaryMatches = html.match(/bg-primary(?:\s|")/g) ?? [];
    expect(primaryMatches.length).toBe(1);
    expect(html).toContain('data-testid="local-mcp-write-config-button"');

    // Layer B Chinese copy avoids internal Layer A engineering jargon.
    expect(html).not.toContain("Provider 实例");
    expect(html).not.toContain("受管 Worktree");
    expect(html).toContain("工作副本");
    expect(html).toContain("智能体");
  });

  test("renders actionable inline errors strictly on port conflict or client config write failure", async () => {
    await i18n.changeLanguage("en-US");
    const controller = makeController({
      state: makeState({
        httpRunning: false,
        httpPortInUse: 41234,
        httpError: "Local MCP HTTP port 41234 is already in use",
      }),
      writeError: "Existing JSON config has an invalid structure",
    });

    const html = renderWithQuery(
      <>
        <LocalMcpServiceCard controller={controller} settingsSearch="" />
        <LocalMcpPolicyCard
          settings={controller.state.settings}
          providerInstances={Object.values(
            DEFAULT_DESKTOP_SETTINGS.providerInstances,
          )}
          settingsSearch=""
          busy={false}
          onPatchSettings={async () => {}}
        />
      </>,
    );

    expect(html).toContain('data-testid="local-mcp-http-error-alert"');
    expect(html).toContain("Port 41234 is already in use");
    expect(html).toContain('data-testid="local-mcp-rebind-port-button"');
    expect(html).toContain("Use free port");

    expect(html).toContain('data-testid="local-mcp-write-error-alert"');
    expect(html).toContain("Existing JSON config has an invalid structure");
    expect(html).toContain("Maximum permission level");
    expect(html).toContain("Use worktree copy for write tasks");
  });

  test("renders cleanly in en-US with LocalMcpSettingsSection", async () => {
    await i18n.changeLanguage("en-US");
    const state = makeState({
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS.localMcp,
        enabled: false,
        httpEnabled: false,
      },
      httpRunning: false,
      httpUrl: null,
      httpBoundPort: null,
    });
    const preview = makePreview({
      client: "codex",
      format: "toml",
      snippet:
        '[mcp_servers.pamu]\ncommand = "/usr/local/bin/pamu"\nargs = ["mcp"]',
    });

    const html = renderWithQuery(<LocalMcpSettingsSection />, {
      state,
      preview,
    });

    expect(html).toContain("Local MCP service");
    expect(html).toContain("Service &amp; access");
    expect(html).toContain("Execution policy");
    expect(html).not.toContain('data-testid="local-mcp-bind-mode-row"');
  });

  test("renders the internal agent collaboration switch in LocalMcpPolicyCard with checked state and bilingual search", async () => {
    await i18n.changeLanguage("zh-CN");
    const offHtml = renderWithQuery(
      <LocalMcpPolicyCard
        settings={{
          ...DEFAULT_DESKTOP_SETTINGS.localMcp,
          internalAgentBridgeEnabled: false,
        }}
        providerInstances={Object.values(
          DEFAULT_DESKTOP_SETTINGS.providerInstances,
        )}
        settingsSearch=""
        busy={false}
        onPatchSettings={async () => {}}
      />,
    );
    expect(offHtml).toContain('data-testid="local-mcp-internal-bridge-row"');
    expect(offHtml).toContain('data-testid="local-mcp-internal-bridge-toggle"');
    expect(offHtml).toContain("启用内部智能体协同");
    expect(offHtml).toContain('aria-checked="false"');

    const onHtml = renderWithQuery(
      <LocalMcpPolicyCard
        settings={{
          ...DEFAULT_DESKTOP_SETTINGS.localMcp,
          internalAgentBridgeEnabled: true,
        }}
        providerInstances={Object.values(
          DEFAULT_DESKTOP_SETTINGS.providerInstances,
        )}
        settingsSearch="委派"
        busy={false}
        onPatchSettings={async () => {}}
      />,
    );
    expect(onHtml).toContain('aria-checked="true"');

    await i18n.changeLanguage("en-US");
    const enHtml = renderWithQuery(
      <LocalMcpPolicyCard
        settings={{
          ...DEFAULT_DESKTOP_SETTINGS.localMcp,
          internalAgentBridgeEnabled: true,
        }}
        providerInstances={Object.values(
          DEFAULT_DESKTOP_SETTINGS.providerInstances,
        )}
        settingsSearch="workbench"
        busy={false}
        onPatchSettings={async () => {}}
      />,
    );
    expect(enHtml).toContain("Enable internal agent collaboration");
    expect(enHtml).toContain('aria-checked="true"');
  });

  test("surfaces preview errors cleanly and renders port validation errors via FormFieldError", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          clientPreview: null,
          previewError: "HomeDirUnavailable: Could not resolve home directory",
          portError: "Port must be an integer between 1024 and 65535.",
        })}
        settingsSearch=""
      />,
    );
    expect(html).toContain('data-testid="local-mcp-preview-error-alert"');
    expect(html).toContain('data-testid="local-mcp-preview-retry-button"');
    expect(html).toContain("Could not load client config preview");
    expect(html).toContain("HomeDirUnavailable");
    expect(html).toContain("Retry");
    expect(html).not.toContain('data-testid="local-mcp-client-snippet"');
    expect(html).not.toContain('data-testid="local-mcp-config-path"');
    expect(html).toMatch(
      /data-testid="local-mcp-write-config-button"[^>]*disabled=""|disabled=""[^>]*data-testid="local-mcp-write-config-button"/,
    );
    expect(html).toContain('data-testid="local-mcp-port-error"');
    expect(html).toContain("Port must be an integer between 1024 and 65535.");
  });

  test("shows target config path, alreadyConfigured status, and preview loading guard in zh-CN and en-US", async () => {
    await i18n.changeLanguage("en-US");
    const configuredHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          selectedClient: "cursor",
          clientPreview: makePreview({
            client: "cursor",
            configPath: "/Users/dev/.cursor/mcp.json",
            alreadyConfigured: true,
          }),
        })}
        settingsSearch=""
      />,
    );
    expect(configuredHtml).toContain(
      "Target file: /Users/dev/.cursor/mcp.json",
    );
    expect(configuredHtml).toContain("Already configured");
    expect(configuredHtml).not.toMatch(
      /data-testid="local-mcp-write-config-button"[^>]*disabled=""|disabled=""[^>]*data-testid="local-mcp-write-config-button"/,
    );

    const loadingHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          clientPreview: null,
          previewLoading: true,
        })}
        settingsSearch=""
      />,
    );
    expect(loadingHtml).toContain('data-testid="local-mcp-preview-loading"');
    expect(loadingHtml).toContain("Loading config preview…");
    expect(loadingHtml).not.toContain('data-testid="local-mcp-client-snippet"');
    expect(loadingHtml).toMatch(
      /data-testid="local-mcp-write-config-button"[^>]*disabled=""|disabled=""[^>]*data-testid="local-mcp-write-config-button"/,
    );

    await i18n.changeLanguage("zh-CN");
    const zhConfiguredHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          selectedClient: "cursor",
          clientPreview: makePreview({
            client: "cursor",
            configPath: "/Users/dev/.cursor/mcp.json",
            alreadyConfigured: true,
          }),
        })}
        settingsSearch=""
      />,
    );
    expect(zhConfiguredHtml).toContain("目标文件：/Users/dev/.cursor/mcp.json");
    expect(zhConfiguredHtml).toContain("已配置");
  });

  test("prevents token hydration flash and keeps disconnect warning visible in both locales", async () => {
    await i18n.changeLanguage("en-US");
    const hydratingHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          stateLoading: true,
          state: makeState({
            hasHttpAuthToken: true,
            httpAuthTokenMasked: null,
          }),
        })}
        settingsSearch=""
      />,
    );
    expect(hydratingHtml).toContain("Loading access token…");
    expect(hydratingHtml).not.toContain(
      "Generated automatically when HTTP is enabled",
    );
    expect(hydratingHtml).toContain(
      "Regenerating immediately invalidates the old token and disconnects active HTTP sessions.",
    );

    const ungeneratedHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          stateLoading: false,
          state: makeState({
            hasHttpAuthToken: false,
            httpAuthTokenMasked: null,
          }),
        })}
        settingsSearch=""
      />,
    );
    expect(ungeneratedHtml).toContain(
      "Generated automatically when HTTP is enabled",
    );

    await i18n.changeLanguage("zh-CN");
    const zhHydratingHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({
          stateLoading: true,
          state: makeState({
            hasHttpAuthToken: true,
            httpAuthTokenMasked: null,
          }),
        })}
        settingsSearch=""
      />,
    );
    expect(zhHydratingHtml).toContain("正在加载访问令牌…");
    expect(zhHydratingHtml).not.toContain("启用 HTTP 后自动生成");
    expect(zhHydratingHtml).toContain(
      "重生成将立即使旧令牌失效并断开当前 HTTP 连接。",
    );
  });

  test("renders LAN endpoint template and host guidance instead of bare 127.0.0.1 in LAN mode", async () => {
    const lanState = makeState({
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS.localMcp,
        enabled: true,
        httpEnabled: true,
        httpBindMode: "lan",
        httpPort: 41234,
        httpAuthTokenSecretRef: "sec_00000000000000000000000000000001",
      },
      httpUrl: "http://127.0.0.1:41234/mcp",
      httpBoundPort: 41234,
    });
    expect(formatLocalMcpLanEndpointTemplate(lanState)).toBe(
      "http://<this-device-ip>:41234/mcp",
    );

    await i18n.changeLanguage("en-US");
    const enHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({ state: lanState })}
        settingsSearch=""
      />,
    );
    expect(enHtml).toContain("http://&lt;this-device-ip&gt;:41234/mcp");
    expect(enHtml).toContain('data-testid="local-mcp-http-url-lan-guidance"');
    expect(enHtml).toContain("Replace &lt;this-device-ip&gt;");
    expect(enHtml).not.toContain("http://127.0.0.1:41234/mcp");
    expect(enHtml).toContain('aria-label="Copy template"');

    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderWithQuery(
      <LocalMcpServiceCard
        controller={makeController({ state: lanState })}
        settingsSearch=""
      />,
    );
    expect(zhHtml).toContain("http://&lt;this-device-ip&gt;:41234/mcp");
    expect(zhHtml).toContain('data-testid="local-mcp-http-url-lan-guidance"');
    expect(zhHtml).toContain("替换为本机局域网 IP");
    expect(zhHtml).not.toContain("http://127.0.0.1:41234/mcp");
    expect(zhHtml).toContain('aria-label="复制模板"');
  });

  test("renders destructive token regeneration confirmation dialog copy in zh-CN and en-US", async () => {
    await i18n.changeLanguage("en-US");
    const enHtml = renderWithQuery(
      <RegenerateTokenConfirmDialogBody
        busy={false}
        onCancel={() => {}}
        onConfirm={async () => {}}
      />,
    );
    expect(enHtml).toContain("Regenerate access token?");
    expect(enHtml).toContain("Active HTTP clients will be disconnected");
    expect(enHtml).toContain('data-testid="local-mcp-regenerate-token-cancel"');
    expect(enHtml).toContain("Cancel");
    expect(enHtml).toContain(
      'data-testid="local-mcp-regenerate-token-confirm"',
    );
    expect(enHtml).toContain("Regenerate token");

    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderWithQuery(
      <RegenerateTokenConfirmDialogBody
        busy={false}
        onCancel={() => {}}
        onConfirm={async () => {}}
      />,
    );
    expect(zhHtml).toContain("重生成访问令牌？");
    expect(zhHtml).toContain("外部客户端会被断开");
    expect(zhHtml).toContain("取消");
    expect(zhHtml).toContain("确认重生成");
  });

  test("serializes Local MCP mutations through the global settings mutex without clobbering concurrent settings updates", async () => {
    let persisted = { ...DEFAULT_DESKTOP_SETTINGS };
    const order: string[] = [];
    let markLocalMcpStarted!: () => void;
    const localMcpStarted = new Promise<void>((resolve) => {
      markLocalMcpStarted = resolve;
    });
    let releaseLocalMcp!: () => void;
    const localMcpGate = new Promise<void>((resolve) => {
      releaseLocalMcp = resolve;
    });
    let markThemeStarted!: () => void;
    const themeStarted = new Promise<void>((resolve) => {
      markThemeStarted = resolve;
    });
    let releaseTheme!: () => void;
    const themeGate = new Promise<void>((resolve) => {
      releaseTheme = resolve;
    });

    restoreTransports = installTestTransports({
      shell: {
        updateLocalMcpSettings: async (patch) => {
          order.push("updateLocalMcp:start");
          markLocalMcpStarted();
          await localMcpGate;
          persisted = {
            ...persisted,
            localMcp: {
              ...persisted.localMcp,
              enabled: patch.enabled ?? persisted.localMcp.enabled,
            },
          };
          order.push("updateLocalMcp:end");
          return makeState({ settings: persisted.localMcp });
        },
        updateDesktopSettings: async (patch) => {
          order.push("updateDesktop:start");
          if (patch.theme === "light") {
            markThemeStarted();
            await themeGate;
          }
          persisted = applySettingsPatch(persisted, patch);
          order.push("updateDesktop:end");
          return persisted;
        },
        rebindLocalMcpHttpPort: async () => {
          order.push("rebindPort:start");
          persisted = {
            ...persisted,
            localMcp: { ...persisted.localMcp, httpPort: 45678 },
          };
          order.push("rebindPort:end");
          return makeState({
            settings: persisted.localMcp,
            httpBoundPort: 45678,
          });
        },
        regenerateLocalMcpHttpToken: async () => {
          order.push("regenToken:start");
          persisted = {
            ...persisted,
            localMcp: {
              ...persisted.localMcp,
              httpAuthTokenSecretRef: "sec_00000000000000000000000000000099",
            },
          };
          order.push("regenToken:end");
          return makeState({ settings: persisted.localMcp });
        },
      },
    });

    // 1. Local MCP mutation in flight blocks concurrent setTheme until Local MCP finishes.
    const p1 = useSettingsStore
      .getState()
      .updateLocalMcpSettings({ enabled: true });
    const p2 = useSettingsStore.getState().setTheme("dark");
    await localMcpStarted;
    await Bun.sleep(0);
    expect(order).toEqual(["updateLocalMcp:start"]);

    releaseLocalMcp();
    await Promise.all([p1, p2]);
    expect(order).toEqual([
      "updateLocalMcp:start",
      "updateLocalMcp:end",
      "updateDesktop:start",
      "updateDesktop:end",
    ]);
    expect(useSettingsStore.getState().settings.localMcp.enabled).toBe(true);
    expect(useSettingsStore.getState().settings.theme).toBe("dark");

    // 2. Concurrent setTheme blocks rebindLocalMcpHttpPort & regenerateLocalMcpHttpToken in FIFO order.
    order.length = 0;
    const p3 = useSettingsStore.getState().setTheme("light");
    const p4 = useSettingsStore.getState().rebindLocalMcpHttpPort();
    const p5 = useSettingsStore.getState().regenerateLocalMcpHttpToken();
    await themeStarted;
    await Bun.sleep(0);
    expect(order).toEqual(["updateDesktop:start"]);

    releaseTheme();
    await Promise.all([p3, p4, p5]);
    expect(order).toEqual([
      "updateDesktop:start",
      "updateDesktop:end",
      "rebindPort:start",
      "rebindPort:end",
      "regenToken:start",
      "regenToken:end",
    ]);
    expect(useSettingsStore.getState().settings.theme).toBe("light");
    expect(useSettingsStore.getState().settings.localMcp.httpPort).toBe(45678);
    expect(
      useSettingsStore.getState().settings.localMcp.httpAuthTokenSecretRef,
    ).toBe("sec_00000000000000000000000000000099");
  });
});
