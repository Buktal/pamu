/**
 * Unit tests for W5.7b first-class API Key / Base URL / endpoint presets
 * mapped cleanly onto encrypted `EnvVarDraftRow` entries.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import type { EnvVarDraftRow } from "@/features/providers/config/driverFieldSchema";
import { ProviderApiCredentialsPanel } from "@/features/providers/config/ProviderApiCredentialsPanel";
import {
  applyProviderPresetToEnv,
  DRIVER_API_CREDENTIAL_BINDINGS,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
} from "@/features/providers/config/providerPresets";
import i18n from "@/i18n";

describe("W5.7b first-class provider API Key, Base URL & presets", () => {
  test("applies curated presets and updates/clears Base URL and sensitive API Key rows", () => {
    const claudeBinding = DRIVER_API_CREDENTIAL_BINDINGS.claude;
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
          driver="claude"
          rows={[]}
          disabled={false}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("provider-api-credentials-panel");
    expect(html).toContain("provider-preset-claude-openrouter");
    expect(html).toContain("provider-firstclass-apikey-input");
    expect(html).toContain("provider-firstclass-baseurl-input");

    const acpHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderApiCredentialsPanel
          driver="acp"
          rows={[]}
          disabled={false}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(acpHtml).toBe("");
  });
});
