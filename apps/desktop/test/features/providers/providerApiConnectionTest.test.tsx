/**
 * Unit and SSR rendering tests for API credential draft validation, catalog query-key isolation
 * across auth mode / Base URL changes, bilingual API endpoint error localization, Models card
 * error banners, and the Agent Configuration Test Connection control.
 */

import { describe, expect, test } from "bun:test";
import {
  PROVIDER_CONNECTION_SLOW_LATENCY_MS,
  type ProviderInstanceConfig,
  type TestProviderConnectionInput,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { testProviderConnection } from "@/agent/shell";
import { ProviderApiCredentialsPanel } from "@/features/providers/config/ProviderApiCredentialsPanel";
import {
  buildDryRunConnectionTestInput,
  classifyConnectionLatencyTier,
  resolveConnectionAuthMode,
} from "@/features/providers/config/providerConnectionTest";
import {
  createInstanceFormDraft,
  type EnvVarDraftRow,
} from "@/features/providers/config/providerFieldSchema";
import {
  isLoopbackOllamaBaseUrl,
  isValidApiBaseUrl,
  validateApiCredentialsDraft,
} from "@/features/providers/config/providerPresets";
import { ProviderModelsCardView } from "@/features/providers/models";
import { ProviderSaveBar } from "@/features/providers/ProviderDetailSection";
import { ProviderStatusConnectionCard } from "@/features/providers/ProviderStatusConnectionCard";
import { PROVIDER_UI_CATALOG } from "@/features/providers/providerDescriptorUi";
import { localizeProviderAuthDetail } from "@/features/providers/status/localizeProviderProbe";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import { deriveProviderReadiness } from "@/features/providers/status/providerReadiness";
import i18n from "@/i18n";
import {
  buildInstanceProviderSettings,
  computeInstanceEnvironmentFingerprint,
} from "@/lib/providerDescriptors";
import { refreshProviderCatalogForInstance } from "@/state";
import { providerCatalogQueryKey } from "@/state/queries";

function makeClaudeInstance(
  environment: ProviderInstanceConfig["environment"] = [],
): ProviderInstanceConfig {
  return {
    id: "claude-default",
    providerKind: "claude",
    displayName: "Claude Code",
    accentColor: "amber",
    enabled: true,
    builtinDefault: true,
    favoriteModels: [],
    hiddenModels: [],
    costMultiplierBps: null,
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
    environment,
    config: {
      providerKind: "claude",
      binaryPath: null,
      homePath: null,
      customModels: [],
    },
  };
}

function makeRow(overrides: Partial<EnvVarDraftRow>): EnvVarDraftRow {
  return {
    rowId: "row-1",
    name: "",
    sensitive: false,
    value: "",
    hasStoredSecret: false,
    secretMode: "keep",
    ...overrides,
  };
}

describe("API credential validation and endpoint URL checks", () => {
  test("accepts valid http/https Base URLs and rejects malformed or credentialed URLs", () => {
    expect(isValidApiBaseUrl("https://api.anthropic.com")).toBe(true);
    expect(isValidApiBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isValidApiBaseUrl("not-a-url")).toBe(false);
    expect(isValidApiBaseUrl("ftp://example.com")).toBe(false);
    expect(isValidApiBaseUrl("https://user:pass@example.com")).toBe(false);
    expect(isValidApiBaseUrl("https://example.com?foo=bar")).toBe(false);
    expect(isValidApiBaseUrl("https://example.com/v1#frag")).toBe(false);
  });

  test("requires a stored or non-empty drafted API key and valid optional Base URL", () => {
    expect(validateApiCredentialsDraft("claude", [])).toBe("missing_api_key");

    const clearedKey = [
      makeRow({
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        hasStoredSecret: true,
        secretMode: "clear",
      }),
    ];
    expect(validateApiCredentialsDraft("claude", clearedKey)).toBe(
      "missing_api_key",
    );

    const invalidUrlRows = [
      makeRow({
        rowId: "r1",
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        secretMode: "set",
        value: "test-api-key-fixture",
      }),
      makeRow({
        rowId: "r2",
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "bad-url",
      }),
    ];
    expect(validateApiCredentialsDraft("claude", invalidUrlRows)).toBe(
      "invalid_base_url",
    );

    const validStoredKey = [
      makeRow({
        rowId: "r1",
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        hasStoredSecret: true,
        secretMode: "keep",
      }),
      makeRow({
        rowId: "r2",
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://proxy.example.com/anthropic",
      }),
    ];
    expect(validateApiCredentialsDraft("claude", validStoredKey)).toBeNull();
  });

  test("allows keyless save and dry-run test for local loopback Ollama URLs while requiring keys elsewhere", () => {
    for (const localOllamaUrl of [
      "http://127.0.0.1:11434/v1",
      "http://localhost:11434/v1",
      "http://[::1]:11434/v1",
      "http://127.0.0.1:11434",
    ]) {
      expect(isLoopbackOllamaBaseUrl(localOllamaUrl)).toBe(true);
      const rows = [
        makeRow({
          rowId: "ollama-url",
          name: "OPENAI_BASE_URL",
          sensitive: false,
          value: localOllamaUrl,
        }),
      ];
      expect(validateApiCredentialsDraft("codex", rows)).toBeNull();
      expect(validateApiCredentialsDraft("opencode", rows)).toBeNull();

      const codexInstance: ProviderInstanceConfig = {
        ...makeClaudeInstance(),
        id: "codex-ollama",
        providerKind: "codex",
        displayName: "Codex Local",
        config: {
          providerKind: "codex",
          binaryPath: null,
          homePath: null,
          shadowHomePath: null,
          customModels: [],
        },
      };
      expect(
        buildDryRunConnectionTestInput({ instance: codexInstance, rows }),
      ).toEqual({
        ok: true,
        input: {
          providerKind: "codex",
          instanceId: "codex-ollama",
          authMode: "openai_bearer",
          apiKeyEnv: "OPENAI_API_KEY",
          baseUrl: localOllamaUrl,
          credential: {
            kind: "inline",
            apiKey: "",
          },
        },
      });
    }

    for (const nonKeylessUrl of [
      "http://127.0.0.1:8080/v1",
      "http://192.168.1.50:11434/v1",
      "http://127.example.com:11434/v1",
      "https://api.openai.com/v1",
    ]) {
      expect(isLoopbackOllamaBaseUrl(nonKeylessUrl)).toBe(false);
      const rows = [
        makeRow({
          rowId: "remote-url",
          name: "OPENAI_BASE_URL",
          sensitive: false,
          value: nonKeylessUrl,
        }),
      ];
      expect(validateApiCredentialsDraft("codex", rows)).toBe(
        "missing_api_key",
      );
    }
  });
});

describe("Catalog query key isolation across auth modes and Base URL edits", () => {
  test("produces distinct React Query keys for official login vs API key vs Base URL change without leaking secrets", () => {
    const official = makeClaudeInstance([]);
    const apiDefault = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "env:claude-default:ANTHROPIC_API_KEY",
      },
    ]);
    const apiCustomUrl = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "env:claude-default:ANTHROPIC_API_KEY",
      },
      {
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://proxy.example.com",
        secretRef: null,
      },
    ]);

    const keyOfficial = providerCatalogQueryKey(
      buildInstanceProviderSettings(official),
      "/repo",
      computeInstanceEnvironmentFingerprint(official.environment),
    );
    const keyApiDefault = providerCatalogQueryKey(
      buildInstanceProviderSettings(apiDefault),
      "/repo",
      computeInstanceEnvironmentFingerprint(apiDefault.environment),
    );
    const keyApiCustom = providerCatalogQueryKey(
      buildInstanceProviderSettings(apiCustomUrl),
      "/repo",
      computeInstanceEnvironmentFingerprint(apiCustomUrl.environment),
    );

    expect(keyOfficial).not.toEqual(keyApiDefault);
    expect(keyApiDefault).not.toEqual(keyApiCustom);
  });
});

describe("Bilingual API endpoint error localization and UI rendering", () => {
  test("localizes backend ApiEndpointError messages in zh-CN and en-US", async () => {
    const prevLang = i18n.language;
    try {
      await i18n.changeLanguage("zh-CN");
      expect(
        localizeProviderAuthDetail(
          "API authentication failed (HTTP 401)",
          i18n.t.bind(i18n),
        ),
      ).toContain("HTTP 401");
      expect(
        localizeProviderAuthDetail(
          "Could not connect to API endpoint",
          i18n.t.bind(i18n),
        ),
      ).toContain("无法连接");
      expect(
        localizeProviderAuthDetail(
          "API endpoint returned HTTP 404; /models is unavailable",
          i18n.t.bind(i18n),
        ),
      ).toBe("主机可达，但接口未开放模型列表（HTTP 404）");
      expect(
        localizeProviderAuthDetail(
          "API endpoint returned HTTP 405; /models is unavailable",
          i18n.t.bind(i18n),
        ),
      ).toBe("主机可达，但接口未开放模型列表（HTTP 405）");

      await i18n.changeLanguage("en-US");
      expect(
        localizeProviderAuthDetail(
          "API endpoint returned HTTP 500",
          i18n.t.bind(i18n),
        ),
      ).toContain("HTTP 500");
      expect(
        localizeProviderAuthDetail(
          "API endpoint returned HTTP 404; /models is unavailable",
          i18n.t.bind(i18n),
        ),
      ).toBe("Host reachable, but /models is disabled (HTTP 404)");
      expect(
        localizeProviderAuthDetail(
          "API endpoint returned HTTP 405; /models is unavailable",
          i18n.t.bind(i18n),
        ),
      ).toBe("Host reachable, but /models is disabled (HTTP 405)");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });

  test("renders Test Connection button and inline validation error in ProviderApiCredentialsPanel", async () => {
    const prevLang = i18n.language;
    try {
      await i18n.changeLanguage("en-US");
      const html = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={[]}
            disabled={false}
            canTestConnection={true}
            isTestingConnection={false}
            validationError="invalid_base_url"
            onTestConnection={() => {}}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(html).toContain('data-testid="provider-test-connection-button"');
      expect(html).toContain('data-testid="provider-api-validation-error"');
      expect(html).toContain("Invalid API address");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });

  test("renders localized catalog error banner in ProviderModelsCardView when catalogError is set", async () => {
    const prevLang = i18n.language;
    try {
      await i18n.changeLanguage("en-US");
      const html = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderModelsCardView
            instance={makeClaudeInstance()}
            discoveredModels={[]}
            isLoadingCatalog={false}
            isRefreshingCatalog={false}
            canRefreshCatalog={true}
            catalogError="API authentication failed (HTTP 401)"
            saving={false}
            onRefreshCatalog={() => {}}
            onUpdate={async () => null}
          />
        </I18nextProvider>,
      );
      expect(html).toContain('data-testid="provider-models-error"');
      expect(html).toContain("HTTP 401");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });

  test("refreshProviderCatalogForInstance writes to saved instance fingerprint key and ProviderSaveBar shows inline validation", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const savedInstance = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "env:claude-default:ANTHROPIC_API_KEY",
      },
      {
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://custom.example.com",
        secretRef: null,
      },
    ]);
    const officialInstance = makeClaudeInstance([]);
    let calledForceRefresh = false;

    installTestTransports({
      agent: {
        listProviderCatalog: async (req) => {
          calledForceRefresh = Boolean(req.forceRefresh);
          return {
            models: [
              {
                id: "custom-model",
                displayName: "Custom Model",
                description: null,
                supportsVision: false,
                effortLevels: [],
                defaultEffort: null,
                contextWindow: 128_000,
              },
            ],
            slashCommands: [],
            fetchedAt: 1_700_000_000_000,
            stale: false,
            error: null,
          };
        },
      },
    });
    try {
      await refreshProviderCatalogForInstance(queryClient, {
        instance: savedInstance,
        workspacePath: null,
      });
      expect(calledForceRefresh).toBe(true);
      const savedKey = providerCatalogQueryKey(
        buildInstanceProviderSettings(savedInstance),
        null,
        computeInstanceEnvironmentFingerprint(savedInstance.environment),
      );
      const officialKey = providerCatalogQueryKey(
        buildInstanceProviderSettings(officialInstance),
        null,
        computeInstanceEnvironmentFingerprint(officialInstance.environment),
      );
      expect(
        queryClient.getQueryData<{ models: unknown[] }>(savedKey)?.models,
      ).toHaveLength(1);
      expect(queryClient.getQueryData(officialKey)).toBeUndefined();
    } finally {
      resetTestTransports();
    }

    const barHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderSaveBar
          saving={false}
          canSave={false}
          validationMessage="Enter an API key"
          onSave={async () => null}
          onResetDraft={() => {}}
        />
      </I18nextProvider>,
    );
    expect(barHtml).toContain('data-testid="provider-save-validation-error"');
    expect(barHtml).toContain("Enter an API key");
  });

  test("releases pending force-refresh token even when cancelQueries rejects", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const savedInstance = makeClaudeInstance([]);
    const originalCancel = queryClient.cancelQueries.bind(queryClient);
    let failOnce = true;
    queryClient.cancelQueries = (async (
      ...args: Parameters<typeof originalCancel>
    ) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("cancel failed");
      }
      return originalCancel(...args);
    }) as typeof queryClient.cancelQueries;

    installTestTransports({
      agent: {
        listProviderCatalog: async (req) => ({
          models: [],
          slashCommands: [],
          fetchedAt: req.forceRefresh ? 2 : 1,
          stale: false,
          error: null,
        }),
      },
    });
    try {
      await expect(
        refreshProviderCatalogForInstance(queryClient, {
          instance: savedInstance,
          workspacePath: null,
        }),
      ).rejects.toThrow("cancel failed");
      // Follow-up refresh still works cleanly with no leaked ref-count token.
      const res = await refreshProviderCatalogForInstance(queryClient, {
        instance: savedInstance,
        workspacePath: null,
      });
      expect(res.fetchedAt).toBe(2);
    } finally {
      resetTestTransports();
    }
  });
});

describe("Dry-run Test Connection payload builder, TTFB tiers, and result rendering", () => {
  test("classifies TTFB latency around the single-source 6,000 ms threshold", () => {
    expect(PROVIDER_CONNECTION_SLOW_LATENCY_MS).toBe(6_000);
    expect(classifyConnectionLatencyTier(null)).toBeNull();
    expect(classifyConnectionLatencyTier(0)).toBe("normal");
    expect(
      classifyConnectionLatencyTier(PROVIDER_CONNECTION_SLOW_LATENCY_MS),
    ).toBe("normal");
    expect(
      classifyConnectionLatencyTier(PROVIDER_CONNECTION_SLOW_LATENCY_MS + 1),
    ).toBe("slow");
  });

  test("maps API key env vars to wire auth modes and builds dry-run payloads for inline and stored sec_* drafts", () => {
    expect(resolveConnectionAuthMode("ANTHROPIC_API_KEY")).toBe(
      "anthropic_api_key",
    );
    expect(resolveConnectionAuthMode("ANTHROPIC_AUTH_TOKEN")).toBe(
      "anthropic_bearer",
    );
    expect(resolveConnectionAuthMode("OPENAI_API_KEY")).toBe("openai_bearer");
    expect(resolveConnectionAuthMode("OPENROUTER_API_KEY")).toBe(
      "openai_bearer",
    );
    expect(resolveConnectionAuthMode("GEMINI_API_KEY")).toBe("gemini_api_key");

    const savedClaude = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "sec_claude_stored_ref",
      },
      {
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://saved.example.com",
        secretRef: null,
      },
    ]);

    // 1. Modified Base URL + kept stored secret -> uses StoredSecret ref without plaintext.
    const storedDraft = buildDryRunConnectionTestInput({
      instance: savedClaude,
      rows: [
        makeRow({
          rowId: "r1",
          name: "ANTHROPIC_API_KEY",
          sensitive: true,
          hasStoredSecret: true,
          secretMode: "keep",
        }),
        makeRow({
          rowId: "r2",
          name: "ANTHROPIC_BASE_URL",
          sensitive: false,
          value: "https://unsaved-proxy.example.com/anthropic",
        }),
      ],
    });
    expect(storedDraft).toEqual({
      ok: true,
      input: {
        providerKind: "claude",
        instanceId: "claude-default",
        authMode: "anthropic_api_key",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseUrl: "https://unsaved-proxy.example.com/anthropic",
        credential: {
          kind: "stored_secret",
          secretRef: "sec_claude_stored_ref",
        },
      },
    });

    // 2. Unsaved inline replacement API key + cleared Base URL (official default).
    const inlineDraft = buildDryRunConnectionTestInput({
      instance: savedClaude,
      rows: [
        makeRow({
          rowId: "r1",
          name: "ANTHROPIC_API_KEY",
          sensitive: true,
          hasStoredSecret: true,
          secretMode: "set",
          value: "  sk-unsaved-inline-key  ",
        }),
      ],
    });
    expect(inlineDraft).toEqual({
      ok: true,
      input: {
        providerKind: "claude",
        instanceId: "claude-default",
        authMode: "anthropic_api_key",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseUrl: null,
        credential: {
          kind: "inline",
          apiKey: "sk-unsaved-inline-key",
        },
      },
    });

    // 3. Invalid draft fails pre-flight without touching transport.
    expect(
      buildDryRunConnectionTestInput({ instance: savedClaude, rows: [] }),
    ).toEqual({ ok: false, error: "missing_api_key" });
  });

  test("dispatches dry-run testProviderConnection without invoking updateProviderInstance or probeProviderInstance", async () => {
    const receivedInputs: TestProviderConnectionInput[] = [];
    // Fail-loud transport harness throws if updateProviderInstance or probeProviderInstance is called.
    installTestTransports({
      shell: {
        testProviderConnection: async (input) => {
          receivedInputs.push(input);
          return {
            status: "connected",
            latencyMs: 240,
            httpStatus: 200,
            modelCount: 12,
          };
        },
      },
    });
    try {
      const built = buildDryRunConnectionTestInput({
        instance: makeClaudeInstance(),
        rows: [
          makeRow({
            rowId: "r1",
            name: "ANTHROPIC_API_KEY",
            sensitive: true,
            secretMode: "set",
            value: "sk-dry-run-only-never-persisted",
          }),
          makeRow({
            rowId: "r2",
            name: "ANTHROPIC_BASE_URL",
            sensitive: false,
            value: "https://relay.example.com",
          }),
        ],
      });
      if (!built.ok) throw new Error("expected valid dry-run payload");
      const res = await testProviderConnection(built.input);
      expect(res).toEqual({
        status: "connected",
        latencyMs: 240,
        httpStatus: 200,
        modelCount: 12,
      });
      expect(receivedInputs).toHaveLength(1);
      expect(receivedInputs[0]?.baseUrl).toBe("https://relay.example.com");
      expect(receivedInputs[0]?.credential).toEqual({
        kind: "inline",
        apiKey: "sk-dry-run-only-never-persisted",
      });
    } finally {
      resetTestTransports();
    }
  });

  test("renders normal/slow TTFB badges, 404/405 reachable guidance, and 401/unreachable alerts bilingually without leaking keys", async () => {
    const prevLang = i18n.language;
    const secretDraftRows = [
      makeRow({
        rowId: "r1",
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        secretMode: "set",
        value: "sk-never-render-in-result-banner",
      }),
    ];
    try {
      await i18n.changeLanguage("zh-CN");
      const connectedNormalHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={secretDraftRows}
            disabled={false}
            testResult={{
              status: "connected",
              latencyMs: 185,
              httpStatus: 200,
              modelCount: 6,
            }}
            onTestConnection={() => {}}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(connectedNormalHtml).toContain(
        'data-testid="provider-api-test-result"',
      );
      expect(connectedNormalHtml).toContain('data-status="connected"');
      expect(connectedNormalHtml).toContain('data-latency-tier="normal"');
      expect(connectedNormalHtml).toContain("185 ms · 正常");
      expect(connectedNormalHtml).toContain("发现 6 个模型");

      const connectedSlowHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={secretDraftRows}
            disabled={false}
            testResult={{
              status: "connected",
              latencyMs: 6420,
              httpStatus: 200,
              modelCount: 3,
            }}
            onTestConnection={() => {}}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(connectedSlowHtml).toContain('data-latency-tier="slow"');
      expect(connectedSlowHtml).toContain("6420 ms · 响应较慢");

      const modelsUnsupportedHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={secretDraftRows}
            disabled={false}
            testResult={{
              status: "models_endpoint_unsupported",
              latencyMs: 310,
              httpStatus: 405,
              modelCount: null,
            }}
            onTestConnection={() => {}}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(modelsUnsupportedHtml).toContain(
        'data-status="models_endpoint_unsupported"',
      );
      expect(modelsUnsupportedHtml).toContain('role="status"');
      expect(modelsUnsupportedHtml).toContain("主机可达");
      expect(modelsUnsupportedHtml).toContain("HTTP 405");
      expect(modelsUnsupportedHtml).toContain("手动添加自定义模型");
      expect(modelsUnsupportedHtml).toContain("310 ms · 正常");

      await i18n.changeLanguage("en-US");
      const unauthorizedHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={[]}
            disabled={false}
            testResult={{
              status: "unauthorized",
              latencyMs: 120,
              httpStatus: 401,
              modelCount: null,
            }}
            onTestConnection={() => {}}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(unauthorizedHtml).toContain('data-status="unauthorized"');
      expect(unauthorizedHtml).toContain('role="alert"');
      expect(unauthorizedHtml).toContain("HTTP 401");
      expect(unauthorizedHtml).not.toContain(
        'data-testid="provider-api-test-latency"',
      );
      expect(unauthorizedHtml).not.toContain(
        "sk-never-render-in-result-banner",
      );

      const unreachableHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={[]}
            disabled={false}
            testResult={{
              status: "unreachable",
              latencyMs: null,
              httpStatus: null,
              modelCount: null,
            }}
            onTestConnection={() => {}}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(unreachableHtml).toContain('data-status="unreachable"');
      expect(unreachableHtml).toContain('role="alert"');
      expect(unreachableHtml).toContain("Could not connect");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });

  test("renders localized unknown /models unavailable detail calmly in ProviderStatusConnectionCard while keeping workbench entry enabled", async () => {
    const prevLang = i18n.language;
    const instance = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "env:claude-default:ANTHROPIC_API_KEY",
      },
      {
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://relay.example.com",
        secretRef: null,
      },
    ]);
    const idleAgyController = {
      phase: "idle" as const,
      isLoginInProgress: false,
      authUrl: null,
      hint: null,
      error: null,
      isLoggingOut: false,
      refreshedModelCount: null,
      startLogin: () => {},
      cancelLogin: () => {},
      logout: () => {},
    };
    const renderWithDetail = (detail: string | null) => {
      const readiness = deriveProviderReadiness({
        status: {
          status: "available",
          version: "2.1.0",
          executablePath: "/usr/local/bin/claude",
          auth: { status: "unknown", detail },
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      });
      const html = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderStatusConnectionCard
            active={{
              instance,
              meta: PROVIDER_UI_CATALOG.claude,
              configuredPath: null,
              readiness,
              capabilities: DEFAULT_PROVIDER_CAPABILITIES.claude,
              capabilitiesNegotiated: false,
              isProbing: false,
              isDefault: true,
            }}
            hostActionsAvailable
            cliGuidance={{ guidance: null, latestVersion: null }}
            connection={{
              supportsApiKeySwitch: true,
              mode: "api-key",
              persistedMode: "api-key",
              onModeChange: () => {},
            }}
            form={{
              draft: createInstanceFormDraft(instance),
              isDirty: false,
              saving: false,
              onDraftChange: () => {},
            }}
            runtimeStatus={null}
            agyController={idleAgyController}
            onRecheck={async () => {}}
            onUpdate={async () => null}
            onOpenDocs={async () => {}}
          />
        </I18nextProvider>,
      );
      return { readiness, html };
    };

    try {
      await i18n.changeLanguage("zh-CN");
      const zh404 = renderWithDetail(
        "API endpoint returned HTTP 404; /models is unavailable",
      );
      expect(zh404.readiness.kind).toBe("auth-unknown");
      expect(zh404.readiness.canEnterWorkbench).toBe(true);
      expect(zh404.html).toContain('data-testid="provider-auth-state"');
      expect(zh404.html).toContain("bg-subtle-foreground");
      expect(zh404.html).not.toContain("bg-destructive");
      expect(zh404.html).toContain("登录状态未知");
      expect(zh404.html).toContain(
        "主机可达，但接口未开放模型列表（HTTP 404）",
      );

      await i18n.changeLanguage("en-US");
      const en405 = renderWithDetail(
        "API endpoint returned HTTP 405; /models is unavailable",
      );
      expect(en405.readiness.canEnterWorkbench).toBe(true);
      expect(en405.html).toContain('data-testid="provider-auth-state"');
      expect(en405.html).toContain("Sign-in unknown");
      expect(en405.html).toContain(
        "Host reachable, but /models is disabled (HTTP 405)",
      );

      // Unknown status without detail falls back cleanly to the default API key hint.
      const enNull = renderWithDetail(null);
      expect(enNull.html).not.toContain('data-testid="provider-auth-state"');
      expect(enNull.html).toContain("Injects encrypted API key");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });
});
