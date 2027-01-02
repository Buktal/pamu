/**
 * Unit tests for first-class API Key / Base URL / endpoint presets
 * mapped cleanly onto encrypted `EnvVarDraftRow` entries.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { ProviderApiCredentialsPanel } from "@/features/providers/config/ProviderApiCredentialsPanel";
import type { EnvVarDraftRow } from "@/features/providers/config/providerFieldSchema";
import {
  applyProviderPresetToEnv,
  clearManagedApiCredentials,
  clearNonDefaultPresetBaseUrls,
  inferProviderPresetFromEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  resolveActiveApiCredentialEnvNames,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
  validateApiCredentialsDraft,
} from "@/features/providers/config/providerPresets";
import i18n from "@/i18n";

describe("first-class provider API Key, Base URL & presets", () => {
  test("applies curated presets and updates/clears Base URL and sensitive API Key rows", () => {
    const claudeBinding = PROVIDER_API_CREDENTIAL_BINDINGS.claude;
    expect(claudeBinding).toBeDefined();
    const deepseek = claudeBinding?.presets.find(
      (p) => p.id === "claude-deepseek",
    );
    if (!deepseek) throw new Error("expected claude-deepseek preset");

    let rows: EnvVarDraftRow[] = [];
    rows = applyProviderPresetToEnv(rows, deepseek);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe(
      "https://api.deepseek.com/anthropic",
    );

    rows = upsertSecretEnvVar(rows, "ANTHROPIC_API_KEY", {
      hasStoredSecret: false,
      mode: "set",
      inputValue: "sk-test-1234",
    });
    const secretDraft = readSecretEnvVarDraft(rows, "ANTHROPIC_API_KEY");
    expect(secretDraft.mode).toBe("set");
    expect(secretDraft.inputValue).toBe("sk-test-1234");
    expect(rows.find((r) => r.name === "ANTHROPIC_API_KEY")?.sensitive).toBe(
      true,
    );

    // Clearing Base URL removes the plain override row cleanly.
    rows = upsertPlainEnvVar(rows, "ANTHROPIC_BASE_URL", "   ");
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe("");
    expect(rows.some((r) => r.name === "ANTHROPIC_BASE_URL")).toBe(false);
  });

  test("renders ProviderApiCredentialsPanel with presets, API key, and Base URL inputs", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderApiCredentialsPanel
          providerKind="claude"
          rows={[]}
          disabled={false}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("provider-api-credentials-panel");
    expect(html).toContain('data-selected-preset="anthropic-official"');
    expect(html).toContain("provider-preset-select");
    expect(html).toContain("provider-firstclass-apikey-input");
    expect(html).toContain("provider-firstclass-baseurl-input");
    expect(html).not.toContain("provider-preset-claude-openrouter");

    const acpHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderApiCredentialsPanel
          providerKind="acp"
          rows={[]}
          disabled={false}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(acpHtml).toBe("");
  });

  test("infers persisted OpenCode/Pi presets from rows and clears conflicting sibling Base URL vars on switch", () => {
    const opencodeBinding = PROVIDER_API_CREDENTIAL_BINDINGS.opencode;
    const openrouter = opencodeBinding?.presets.find(
      (p) => p.id === "opencode-openrouter",
    );
    const anthropic = opencodeBinding?.presets.find(
      (p) => p.id === "opencode-anthropic",
    );
    const deepseek = opencodeBinding?.presets.find(
      (p) => p.id === "opencode-deepseek",
    );
    if (!openrouter || !anthropic || !deepseek) {
      throw new Error("expected opencode presets");
    }

    // Saving Anthropic then switching to DeepSeek must remove stale ANTHROPIC_BASE_URL.
    let rows: EnvVarDraftRow[] = [];
    rows = applyProviderPresetToEnv(rows, anthropic);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe(
      "https://api.anthropic.com",
    );
    rows = applyProviderPresetToEnv(rows, deepseek);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe("");
    expect(readPlainEnvVar(rows, "DEEPSEEK_BASE_URL")).toBe(
      "https://api.deepseek.com/v1",
    );
    expect(inferProviderPresetFromEnv("opencode", rows)?.id).toBe(
      "opencode-deepseek",
    );

    // Reopening OpenCode with stored OPENROUTER_API_KEY + OpenRouter URL restores OPENROUTER_API_KEY input.
    let openrouterRows = applyProviderPresetToEnv([], openrouter);
    openrouterRows = upsertSecretEnvVar(openrouterRows, "OPENROUTER_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    expect(inferProviderPresetFromEnv("opencode", openrouterRows)?.id).toBe(
      "opencode-openrouter",
    );

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderApiCredentialsPanel
          providerKind="opencode"
          rows={openrouterRows}
          disabled={false}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain('data-api-key-env="OPENROUTER_API_KEY"');
    expect(html).toContain('data-selected-preset="opencode-openrouter"');
    expect(html).toContain('data-testid="provider-preset-select"');
    expect(html).toContain("provider-firstclass-apikey-masked");
    expect(html).not.toContain("(OPENROUTER_API_KEY)</label>");

    // Non-preset Base URL resolves to the explicit custom endpoint option.
    const customRows = upsertPlainEnvVar(
      [],
      "ANTHROPIC_BASE_URL",
      "https://proxy.internal.example/anthropic",
    );
    const customHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderApiCredentialsPanel
          providerKind="claude"
          rows={customRows}
          disabled={false}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(customHtml).toContain('data-selected-preset="custom"');
  });

  test("clearManagedApiCredentials clears managed keys and URLs while preserving custom env vars", () => {
    const rows: EnvVarDraftRow[] = [
      {
        rowId: "r-stored",
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: "",
        hasStoredSecret: true,
        secretMode: "keep",
      },
      {
        rowId: "r-url",
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://api.deepseek.com/anthropic",
        hasStoredSecret: false,
        secretMode: "keep",
      },
      {
        rowId: "r-custom",
        name: "HTTP_PROXY",
        sensitive: false,
        value: "http://127.0.0.1:7890",
        hasStoredSecret: false,
        secretMode: "keep",
      },
      {
        rowId: "r-unsaved-secret",
        name: "OPENAI_API_KEY",
        sensitive: true,
        value: "sk-temp",
        hasStoredSecret: false,
        secretMode: "set",
      },
    ];

    const claudeCleared = clearManagedApiCredentials("claude", rows);
    expect(claudeCleared).toEqual([
      {
        rowId: "r-stored",
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: "",
        hasStoredSecret: true,
        secretMode: "clear",
      },
      {
        rowId: "r-custom",
        name: "HTTP_PROXY",
        sensitive: false,
        value: "http://127.0.0.1:7890",
        hasStoredSecret: false,
        secretMode: "keep",
      },
      {
        rowId: "r-unsaved-secret",
        name: "OPENAI_API_KEY",
        sensitive: true,
        value: "sk-temp",
        hasStoredSecret: false,
        secretMode: "set",
      },
    ]);

    const codexCleared = clearManagedApiCredentials("codex", rows);
    expect(codexCleared.some((r) => r.name === "OPENAI_API_KEY")).toBe(false);
    expect(codexCleared.some((r) => r.name === "HTTP_PROXY")).toBe(true);
  });

  test("validates default active key in Custom mode even when Base URL matches a preset", () => {
    const deepseek = PROVIDER_API_CREDENTIAL_BINDINGS.opencode?.presets.find(
      (preset) => preset.id === "opencode-deepseek",
    );
    if (!deepseek) throw new Error("expected opencode-deepseek preset");

    let rows = applyProviderPresetToEnv([], deepseek);
    rows = upsertSecretEnvVar(rows, "DEEPSEEK_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    // Preset inference sees DEEPSEEK_API_KEY as valid, whereas explicit Custom mode checks default OPENAI_API_KEY.
    expect(validateApiCredentialsDraft("opencode", rows)).toBeNull();
    expect(
      validateApiCredentialsDraft("opencode", rows, { customSelected: true }),
    ).toBe("missing_api_key");

    const piOpenAi = PROVIDER_API_CREDENTIAL_BINDINGS.pi?.presets.find(
      (preset) => preset.baseUrl.length > 0,
    );
    if (!piOpenAi) throw new Error("expected pi preset with baseUrl");
    let piRows = applyProviderPresetToEnv([], piOpenAi);
    piRows = upsertSecretEnvVar(piRows, piOpenAi.apiKeyEnvName, {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    expect(validateApiCredentialsDraft("pi", piRows)).toBeNull();
    expect(
      validateApiCredentialsDraft("pi", piRows, { customSelected: true }),
    ).toBe("missing_api_key");
  });

  test("round7: custom Base URL stays custom even when an orphaned non-default preset secret exists", () => {
    const rows = upsertSecretEnvVar([], "OPENROUTER_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    rows.push({
      rowId: "custom-url",
      name: "OPENAI_BASE_URL",
      sensitive: false,
      value: "https://llm.internal.example/v1",
      hasStoredSecret: false,
      secretMode: "set",
    });
    expect(inferProviderPresetFromEnv("opencode", rows)).toBeNull();
  });

  test("round8: custom Base URL edits preserve preset API keys on multi-key providers", () => {
    // opencode-openrouter -> edited OPENROUTER_BASE_URL preserves OPENROUTER_API_KEY.
    let openRouterRows = upsertSecretEnvVar([], "OPENROUTER_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    openRouterRows = upsertPlainEnvVar(
      openRouterRows,
      "OPENROUTER_BASE_URL",
      "https://proxy.internal.example/v1",
    );
    expect(inferProviderPresetFromEnv("opencode", openRouterRows)).toBeNull();
    expect(
      resolveActiveApiCredentialEnvNames("opencode", openRouterRows, {
        customSelected: false,
        pinnedPresetEnv: {
          apiKeyEnvName: "OPENROUTER_API_KEY",
          baseUrlEnvName: "OPENROUTER_BASE_URL",
        },
      }).activeApiKeyEnv,
    ).toBe("OPENROUTER_API_KEY");
    expect(
      validateApiCredentialsDraft("opencode", openRouterRows, {
        customSelected: false,
        pinnedPresetEnv: {
          apiKeyEnvName: "OPENROUTER_API_KEY",
          baseUrlEnvName: "OPENROUTER_BASE_URL",
        },
      }),
    ).toBeNull();

    // opencode-anthropic -> edited ANTHROPIC_BASE_URL switches to custom while preserving ANTHROPIC_API_KEY & ANTHROPIC_BASE_URL.
    let anthropicRows = upsertSecretEnvVar([], "ANTHROPIC_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    anthropicRows = upsertPlainEnvVar(
      anthropicRows,
      "ANTHROPIC_BASE_URL",
      "https://anthropic-proxy.internal.example",
    );
    expect(inferProviderPresetFromEnv("opencode", anthropicRows)).toBeNull();
    expect(
      resolveActiveApiCredentialEnvNames("opencode", anthropicRows, {
        customSelected: false,
        pinnedPresetEnv: {
          apiKeyEnvName: "ANTHROPIC_API_KEY",
          baseUrlEnvName: "ANTHROPIC_BASE_URL",
        },
      }),
    ).toEqual({
      inferredPreset: null,
      activeApiKeyEnv: "ANTHROPIC_API_KEY",
      activeBaseUrlEnv: "ANTHROPIC_BASE_URL",
    });
  });

  test("round9: editing preset Base URL without explicit Custom keeps preset key active on re-match or clear", () => {
    const binding = PROVIDER_API_CREDENTIAL_BINDINGS.opencode;
    const openrouterPreset = binding?.presets.find(
      (preset) => preset.id === "opencode-openrouter",
    );
    expect(openrouterPreset).toBeDefined();
    if (!openrouterPreset) return;
    let rows = applyProviderPresetToEnv([], openrouterPreset);
    rows = upsertSecretEnvVar(rows, "OPENROUTER_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    // Re-matching the preset URL without customSelected=true restores the preset and its key.
    expect(
      resolveActiveApiCredentialEnvNames("opencode", rows, {
        customSelected: false,
      }),
    ).toEqual({
      inferredPreset: openrouterPreset,
      activeApiKeyEnv: "OPENROUTER_API_KEY",
      activeBaseUrlEnv: openrouterPreset.baseUrlEnvName,
    });
    // Editing to a non-preset URL preserves OPENROUTER_API_KEY.
    const editedRows = upsertPlainEnvVar(
      rows,
      openrouterPreset.baseUrlEnvName,
      "https://openrouter-proxy.example/v1",
    );
    expect(
      resolveActiveApiCredentialEnvNames("opencode", editedRows, {
        customSelected: false,
      }),
    ).toEqual({
      inferredPreset: null,
      activeApiKeyEnv: "OPENROUTER_API_KEY",
      activeBaseUrlEnv: openrouterPreset.baseUrlEnvName,
    });
  });

  test("round10: clears non-default preset Base URL on Custom switch and enforces pinnedPresetEnv in validation", () => {
    const binding = PROVIDER_API_CREDENTIAL_BINDINGS.opencode;
    const anthropicPreset = binding?.presets.find(
      (preset) => preset.id === "opencode-anthropic",
    );
    const openrouterPreset = binding?.presets.find(
      (preset) => preset.id === "opencode-openrouter",
    );
    expect(anthropicPreset).toBeDefined();
    expect(openrouterPreset).toBeDefined();
    if (!anthropicPreset || !openrouterPreset) return;

    const anthropicRows = applyProviderPresetToEnv([], anthropicPreset);
    const customRows = upsertPlainEnvVar(
      clearNonDefaultPresetBaseUrls("opencode", anthropicRows),
      "OPENAI_BASE_URL",
      "https://custom.example/v1",
    );
    expect(readPlainEnvVar(customRows, "ANTHROPIC_BASE_URL")).toBe("");
    expect(inferProviderPresetFromEnv("opencode", customRows)).toBeNull();

    // Stored OPENAI_API_KEY must not satisfy validation when OPENROUTER_API_KEY is pinned.
    let editedRows = upsertSecretEnvVar([], "OPENAI_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    editedRows = upsertPlainEnvVar(
      editedRows,
      openrouterPreset.baseUrlEnvName,
      "https://openrouter-proxy.example/v1",
    );
    expect(
      validateApiCredentialsDraft("opencode", editedRows, {
        customSelected: false,
        pinnedPresetEnv: {
          apiKeyEnvName: openrouterPreset.apiKeyEnvName,
          baseUrlEnvName: openrouterPreset.baseUrlEnvName,
        },
      }),
    ).toBe("missing_api_key");
  });

  test("round12: custom endpoint matching a preset URL with OPENAI_API_KEY stays Custom when preset key is empty", () => {
    const deepseekPreset =
      PROVIDER_API_CREDENTIAL_BINDINGS.opencode?.presets.find(
        (preset) => preset.id === "opencode-deepseek",
      );
    expect(deepseekPreset).toBeDefined();
    if (!deepseekPreset) return;
    let rows = applyProviderPresetToEnv([], deepseekPreset);
    rows = upsertSecretEnvVar(rows, "OPENAI_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    expect(inferProviderPresetFromEnv("opencode", rows)).toBeNull();
  });

  test("round13: explicit customSelected=true stays on default OPENAI_API_KEY after editing Base URL", () => {
    let rows = upsertSecretEnvVar([], "OPENROUTER_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    rows = upsertPlainEnvVar(
      rows,
      "OPENAI_BASE_URL",
      "https://my-custom-gateway.example/v1",
    );
    expect(
      resolveActiveApiCredentialEnvNames("opencode", rows, {
        customSelected: true,
      }),
    ).toEqual({
      inferredPreset: null,
      activeApiKeyEnv: "OPENAI_API_KEY",
      activeBaseUrlEnv: "OPENAI_BASE_URL",
    });
  });

  test("allows keyless local loopback presets and URLs while still requiring keys for remote endpoints", () => {
    const codexOllama = PROVIDER_API_CREDENTIAL_BINDINGS.codex?.presets.find(
      (p) => p.id === "codex-ollama",
    );
    const opencodeOllama =
      PROVIDER_API_CREDENTIAL_BINDINGS.opencode?.presets.find(
        (p) => p.id === "opencode-ollama",
      );
    expect(codexOllama).toBeDefined();
    expect(opencodeOllama).toBeDefined();
    if (!codexOllama || !opencodeOllama) return;

    const codexOllamaRows = applyProviderPresetToEnv([], codexOllama);
    expect(validateApiCredentialsDraft("codex", codexOllamaRows)).toBeNull();

    const opencodeOllamaRows = applyProviderPresetToEnv([], opencodeOllama);
    expect(
      validateApiCredentialsDraft("opencode", opencodeOllamaRows),
    ).toBeNull();

    const localhostRows = upsertPlainEnvVar(
      [],
      "ANTHROPIC_BASE_URL",
      "http://localhost:11434",
    );
    expect(validateApiCredentialsDraft("claude", localhostRows)).toBeNull();

    const ipv6LoopbackRows = upsertPlainEnvVar(
      [],
      "OPENAI_BASE_URL",
      "http://[::1]:11434/v1",
    );
    expect(validateApiCredentialsDraft("codex", ipv6LoopbackRows)).toBeNull();

    const remoteRows = upsertPlainEnvVar(
      [],
      "OPENAI_BASE_URL",
      "https://api.example.com/v1",
    );
    expect(validateApiCredentialsDraft("codex", remoteRows)).toBe(
      "missing_api_key",
    );
  });

  test("keeps all frontend preset env var pairs synchronized with backend endpoint/resolve.rs", () => {
    const endpointRsPath = resolve(
      import.meta.dir,
      "../../../core/adapters/support/src/auth/endpoint/resolve.rs",
    );
    const source = readFileSync(endpointRsPath, "utf8");
    const tableMatch = source.match(
      /pub const API_ENDPOINT_ENV_PAIRS:\s*&\[\(&str,\s*&str\)\]\s*=\s*&\[([\s\S]*?)\];/,
    );
    expect(tableMatch?.[1]).toBeDefined();
    const backendPairs = new Set<string>();
    for (const pair of (tableMatch?.[1] ?? "").matchAll(
      /\(\s*"([A-Z0-9_]+)"\s*,\s*"([A-Z0-9_]+)"\s*\)/g,
    )) {
      backendPairs.add(`${pair[1]}=>${pair[2]}`);
    }
    expect(backendPairs.size).toBeGreaterThanOrEqual(4);

    for (const [providerKind, binding] of Object.entries(
      PROVIDER_API_CREDENTIAL_BINDINGS,
    )) {
      if (!binding) continue;
      const defaultPair = `${binding.defaultApiKeyEnvName}=>${binding.defaultBaseUrlEnvName}`;
      expect(
        backendPairs.has(defaultPair),
        `default binding for ${providerKind} (${defaultPair}) missing from endpoint.rs`,
      ).toBe(true);
      for (const preset of binding.presets) {
        const pair = `${preset.apiKeyEnvName}=>${preset.baseUrlEnvName}`;
        expect(
          backendPairs.has(pair),
          `preset ${preset.id} (${pair}) does not match endpoint.rs API_ENDPOINT_ENV_PAIRS`,
        ).toBe(true);
      }
    }
  });
});
