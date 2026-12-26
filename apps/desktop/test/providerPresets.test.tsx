/**
 * Unit tests for first-class API Key / Base URL / endpoint presets
 * mapped cleanly onto encrypted `EnvVarDraftRow` entries.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { ProviderApiCredentialsPanel } from "@/features/providers/config/ProviderApiCredentialsPanel";
import type { EnvVarDraftRow } from "@/features/providers/config/providerFieldSchema";
import {
  applyProviderPresetToEnv,
  clearManagedApiCredentials,
  inferProviderPresetFromEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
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
    expect(readPlainEnvVar(rows, "OPENAI_BASE_URL")).toBe(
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
    expect(html).not.toContain("(OPENROUTER_API_KEY)");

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
});
