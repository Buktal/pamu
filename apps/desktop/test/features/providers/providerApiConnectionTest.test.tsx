/**
 * Unit and SSR rendering tests for API credential draft validation, catalog query-key isolation
 * across auth mode / Base URL changes, bilingual API endpoint error localization, Models card
 * error banners, and the Agent Configuration Test Connection control.
 */

import { describe, expect, test } from "bun:test";
import type { ProviderInstanceConfig } from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { ProviderApiCredentialsPanel } from "@/features/providers/config/ProviderApiCredentialsPanel";
import type { EnvVarDraftRow } from "@/features/providers/config/providerFieldSchema";
import {
  isValidApiBaseUrl,
  validateApiCredentialsDraft,
} from "@/features/providers/config/providerPresets";
import { ProviderModelsCardView } from "@/features/providers/models";
import { ProviderSaveBar } from "@/features/providers/ProviderDetailSection";
import { localizeProviderAuthDetail } from "@/features/providers/status/localizeProviderProbe";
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

      await i18n.changeLanguage("en-US");
      expect(
        localizeProviderAuthDetail(
          "API endpoint returned HTTP 500",
          i18n.t.bind(i18n),
        ),
      ).toContain("HTTP 500");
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
