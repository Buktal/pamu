/**
 * Unit and SSR rendering tests for Claude API Key tiered model environment variable mapping:
 * - Strict visibility gated to Claude API Key mode (never OAuth/account mode or non-Claude providers).
 * - Direct hydration from instance `environment` with zero duplication in generic env vars editor.
 * - Save compilation: trimmed non-sensitive entries under exact env var names, zero empty leftovers.
 * - Third-party preset prefill, user override/clear, preset switch cleanup, and account-mode cleanup.
 */

import { describe, expect, test } from "bun:test";
import type { ProviderInstanceConfig, ProviderKind } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { ProviderApiCredentialsPanel } from "@/features/providers/config/ProviderApiCredentialsPanel";
import { ProviderConfigForm } from "@/features/providers/config/ProviderConfigForm";
import {
  createInstanceFormDraft,
  type EnvVarDraftRow,
} from "@/features/providers/config/providerFieldSchema";
import {
  compileUpdateInstanceInput,
  isInstanceDraftDirty,
} from "@/features/providers/config/providerFormModel";
import {
  applyProviderPresetToEnv,
  CLAUDE_MODEL_MAPPING_ENV_KEYS,
  CLAUDE_MODEL_MAPPING_FIELDS,
  clearClaudeModelMappingEnvVars,
  clearManagedApiCredentials,
  hasAnyManagedApiCredential,
  inferProviderPresetFromEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  readPlainEnvVar,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
} from "@/features/providers/config/providerPresets";
import { ProviderStatusConnectionCard } from "@/features/providers/ProviderStatusConnectionCard";
import { PROVIDER_UI_CATALOG } from "@/features/providers/providerDescriptorUi";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import { deriveProviderReadiness } from "@/features/providers/status/providerReadiness";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import i18n from "@/i18n";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

const EXPECTED_MAPPING_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

function makeClaudeInstance(
  environment: ProviderInstanceConfig["environment"] = [],
): ProviderInstanceConfig {
  return {
    id: "claude-api",
    providerKind: "claude",
    displayName: "Claude API",
    accentColor: "orange",
    enabled: true,
    builtinDefault: false,
    environment,
    config: {
      providerKind: "claude",
      binaryPath: null,
      homePath: null,
      customModels: [],
    },
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
    hiddenModels: [],
    favoriteModels: [],
    costMultiplierBps: null,
  };
}

function makeInstanceState(
  instance: ProviderInstanceConfig,
): ProviderInstanceState {
  return {
    instance,
    meta: PROVIDER_UI_CATALOG[instance.providerKind],
    configuredPath: null,
    readiness: deriveProviderReadiness({
      status: {
        status: "available",
        version: "2.1.0",
        executablePath: "/usr/local/bin/claude",
        auth: {
          status: "authenticated",
          label: "Anthropic API Key",
          account: null,
        },
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    }),
    capabilities: DEFAULT_PROVIDER_CAPABILITIES[instance.providerKind],
    capabilitiesNegotiated: false,
    isProbing: false,
    isDefault: false,
  };
}

const IDLE_AGY_CONTROLLER = {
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

describe("Claude API Key tiered model mapping — visibility & flat layout", () => {
  test("renders all 5 model mapping fields ONLY in Claude API Key mode, never in OAuth mode or non-Claude providers", async () => {
    const prevLang = i18n.language;
    try {
      await i18n.changeLanguage("zh-CN");
      const claudeInstance = makeClaudeInstance([
        {
          name: "ANTHROPIC_API_KEY",
          sensitive: true,
          value: null,
          secretRef: "sec_claude_api_key_1",
        },
        {
          name: "ANTHROPIC_MODEL",
          sensitive: false,
          value: "deepseek-chat",
          secretRef: null,
        },
      ]);

      const claudeApiHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderStatusConnectionCard
            active={makeInstanceState(claudeInstance)}
            hostActionsAvailable={true}
            cliGuidance={{ guidance: null, latestVersion: null }}
            connection={{
              supportsApiKeySwitch: true,
              mode: "api-key",
              persistedMode: "api-key",
              onModeChange: () => {},
            }}
            form={{
              draft: createInstanceFormDraft(claudeInstance),
              isDirty: false,
              saving: false,
              onDraftChange: () => {},
            }}
            runtimeStatus={null}
            agyController={IDLE_AGY_CONTROLLER}
            onRecheck={async () => {}}
            onUpdate={async () => null}
            onOpenDocs={async () => {}}
          />
        </I18nextProvider>,
      );

      expect(claudeApiHtml).toContain(
        'data-testid="provider-claude-model-mapping"',
      );
      expect(claudeApiHtml).toContain("模型映射");
      expect(claudeApiHtml).toContain("子智能体模型");
      expect(claudeApiHtml).toContain('value="deepseek-chat"');
      expect(claudeApiHtml).toContain(
        'data-testid="provider-claude-model-mapping-clear-all"',
      );
      expect(claudeApiHtml).not.toContain('data-slot="collapsible"');
      for (const field of CLAUDE_MODEL_MAPPING_FIELDS) {
        expect(claudeApiHtml).toContain(
          `data-testid="provider-claude-model-mapping-${field.id}"`,
        );
        expect(claudeApiHtml).toContain(field.envName);
      }

      // Claude Account / OAuth mode must NEVER render model mapping.
      const claudeAccountHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderStatusConnectionCard
            active={makeInstanceState(makeClaudeInstance())}
            hostActionsAvailable={true}
            cliGuidance={{ guidance: null, latestVersion: null }}
            connection={{
              supportsApiKeySwitch: true,
              mode: "account",
              persistedMode: "account",
              onModeChange: () => {},
            }}
            form={{
              draft: createInstanceFormDraft(makeClaudeInstance()),
              isDirty: false,
              saving: false,
              onDraftChange: () => {},
            }}
            runtimeStatus={null}
            agyController={IDLE_AGY_CONTROLLER}
            onRecheck={async () => {}}
            onUpdate={async () => null}
            onOpenDocs={async () => {}}
          />
        </I18nextProvider>,
      );
      expect(claudeAccountHtml).not.toContain("provider-claude-model-mapping");
      for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
        expect(claudeAccountHtml).not.toContain(envKey);
      }

      // Non-Claude providers in API Key mode must NEVER render Claude model mapping.
      const nonClaudeKinds: ProviderKind[] = [
        "codex",
        "opencode",
        "pi",
        "antigravity",
        "acp",
      ];
      for (const providerKind of nonClaudeKinds) {
        const html = renderToStaticMarkup(
          <I18nextProvider i18n={i18n}>
            <ProviderApiCredentialsPanel
              providerKind={providerKind}
              rows={[]}
              disabled={false}
              onChange={() => {}}
            />
          </I18nextProvider>,
        );
        expect(html).not.toContain("provider-claude-model-mapping");
        for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
          expect(html).not.toContain(envKey);
        }
      }

      // English copy check and hidden Clear-all button when empty.
      await i18n.changeLanguage("en-US");
      const emptyEnHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <ProviderApiCredentialsPanel
            providerKind="claude"
            rows={[]}
            disabled={false}
            onChange={() => {}}
          />
        </I18nextProvider>,
      );
      expect(emptyEnHtml).toContain("Model mapping");
      expect(emptyEnHtml).toContain("Subagent model");
      expect(emptyEnHtml).not.toContain(
        "provider-claude-model-mapping-clear-all",
      );
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });
});

describe("Claude API Key tiered model mapping — direct env compilation & deduplication", () => {
  test("hydrates all 5 fields from instance environment, compiles trimmed non-empty vars on save, and drops cleared fields with zero empty leftovers", () => {
    expect([...CLAUDE_MODEL_MAPPING_ENV_KEYS]).toEqual([
      ...EXPECTED_MAPPING_ENV_KEYS,
    ]);

    const initial = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "sec_claude_key_valid",
      },
      {
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://relay.example.com/anthropic",
        secretRef: null,
      },
      {
        name: "HTTP_PROXY",
        sensitive: false,
        value: "http://127.0.0.1:7890",
        secretRef: null,
      },
    ]);

    // 1. Configure all 5 tiered mapping fields (with surrounding spaces to verify trimming on save).
    let draft = createInstanceFormDraft(initial);
    expect(isInstanceDraftDirty(initial, draft)).toBe(false);

    let env = draft.environment;
    env = upsertPlainEnvVar(env, "ANTHROPIC_MODEL", "  custom-main  ");
    env = upsertPlainEnvVar(
      env,
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      " custom-haiku ",
    );
    env = upsertPlainEnvVar(
      env,
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "custom-sonnet",
    );
    env = upsertPlainEnvVar(
      env,
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "  custom-opus",
    );
    env = upsertPlainEnvVar(
      env,
      "CLAUDE_CODE_SUBAGENT_MODEL",
      "custom-subagent  ",
    );
    draft = { ...draft, environment: env };

    expect(isInstanceDraftDirty(initial, draft)).toBe(true);
    const savedPatch = compileUpdateInstanceInput(initial, draft);
    const savedEnv = savedPatch.environment ?? [];

    expect(savedEnv).toContainEqual({
      name: "ANTHROPIC_MODEL",
      sensitive: false,
      value: "custom-main",
      secret: null,
    });
    expect(savedEnv).toContainEqual({
      name: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      sensitive: false,
      value: "custom-haiku",
      secret: null,
    });
    expect(savedEnv).toContainEqual({
      name: "ANTHROPIC_DEFAULT_SONNET_MODEL",
      sensitive: false,
      value: "custom-sonnet",
      secret: null,
    });
    expect(savedEnv).toContainEqual({
      name: "ANTHROPIC_DEFAULT_OPUS_MODEL",
      sensitive: false,
      value: "custom-opus",
      secret: null,
    });
    expect(savedEnv).toContainEqual({
      name: "CLAUDE_CODE_SUBAGENT_MODEL",
      sensitive: false,
      value: "custom-subagent",
      secret: null,
    });
    // Unrelated custom env var stays intact.
    expect(savedEnv).toContainEqual({
      name: "HTTP_PROXY",
      sensitive: false,
      value: "http://127.0.0.1:7890",
      secret: null,
    });

    // 2. Simulate persisted reload: all 5 fields hydrate into ProviderApiCredentialsPanel
    //    and are excluded from Card 3 ProviderEnvVarsEditor (zero duplicate conflicting entries).
    const persisted = makeClaudeInstance([
      {
        name: "ANTHROPIC_API_KEY",
        sensitive: true,
        value: null,
        secretRef: "sec_claude_key_valid",
      },
      {
        name: "ANTHROPIC_BASE_URL",
        sensitive: false,
        value: "https://relay.example.com/anthropic",
        secretRef: null,
      },
      {
        name: "HTTP_PROXY",
        sensitive: false,
        value: "http://127.0.0.1:7890",
        secretRef: null,
      },
      {
        name: "ANTHROPIC_MODEL",
        sensitive: false,
        value: "custom-main",
        secretRef: null,
      },
      {
        name: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        sensitive: false,
        value: "custom-haiku",
        secretRef: null,
      },
      {
        name: "ANTHROPIC_DEFAULT_SONNET_MODEL",
        sensitive: false,
        value: "custom-sonnet",
        secretRef: null,
      },
      {
        name: "ANTHROPIC_DEFAULT_OPUS_MODEL",
        sensitive: false,
        value: "custom-opus",
        secretRef: null,
      },
      {
        name: "CLAUDE_CODE_SUBAGENT_MODEL",
        sensitive: false,
        value: "custom-subagent",
        secretRef: null,
      },
    ]);

    const reloadedDraft = createInstanceFormDraft(persisted);
    expect(isInstanceDraftDirty(persisted, reloadedDraft)).toBe(false);
    expect(readPlainEnvVar(reloadedDraft.environment, "ANTHROPIC_MODEL")).toBe(
      "custom-main",
    );
    expect(
      readPlainEnvVar(
        reloadedDraft.environment,
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      ),
    ).toBe("custom-haiku");
    expect(
      readPlainEnvVar(
        reloadedDraft.environment,
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
      ),
    ).toBe("custom-sonnet");
    expect(
      readPlainEnvVar(
        reloadedDraft.environment,
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
      ),
    ).toBe("custom-opus");
    expect(
      readPlainEnvVar(reloadedDraft.environment, "CLAUDE_CODE_SUBAGENT_MODEL"),
    ).toBe("custom-subagent");

    const configFormHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderConfigForm, {
          active: makeInstanceState(persisted),
          draft: reloadedDraft,
          isDirty: false,
          hostActionsAvailable: true,
          saving: false,
          onDraftChange: () => {},
          onBrowseExecutable: async () => null,
          onBrowseDirectory: async () => null,
        }),
      ),
    );
    const envEditorSlice =
      configFormHtml.split('data-testid="provider-env-editor"')[1] ?? "";
    expect(envEditorSlice).toContain("HTTP_PROXY");
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(envEditorSlice).not.toContain(envKey);
    }

    // 3. Edit one field and clear two others ("" and whitespace "   "): cleared keys disappear completely.
    let editedEnv = upsertPlainEnvVar(
      reloadedDraft.environment,
      "ANTHROPIC_MODEL",
      "custom-main-v2",
    );
    editedEnv = upsertPlainEnvVar(
      editedEnv,
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "",
    );
    editedEnv = upsertPlainEnvVar(
      editedEnv,
      "CLAUDE_CODE_SUBAGENT_MODEL",
      "   ",
    );
    const editedCompiled = compileUpdateInstanceInput(persisted, {
      ...reloadedDraft,
      environment: editedEnv,
    });
    const editedNames = (editedCompiled.environment ?? []).map((e) => e.name);
    expect(editedNames).toContain("ANTHROPIC_MODEL");
    expect(editedNames).toContain("ANTHROPIC_DEFAULT_SONNET_MODEL");
    expect(editedNames).toContain("ANTHROPIC_DEFAULT_OPUS_MODEL");
    expect(editedNames).not.toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL");
    expect(editedNames).not.toContain("CLAUDE_CODE_SUBAGENT_MODEL");
    expect(
      (editedCompiled.environment ?? []).find(
        (e) => e.name === "ANTHROPIC_MODEL",
      )?.value,
    ).toBe("custom-main-v2");
    // Guarantee zero empty-string entries anywhere among model mappings.
    for (const entry of editedCompiled.environment ?? []) {
      if (CLAUDE_MODEL_MAPPING_ENV_KEYS.has(entry.name)) {
        expect(entry.value?.trim().length).toBeGreaterThan(0);
      }
    }

    // 4. Clearing all 5 mappings removes all 5 keys while keeping API key, Base URL, and HTTP_PROXY.
    const allClearedEnv = clearClaudeModelMappingEnvVars(
      reloadedDraft.environment,
    );
    const allClearedCompiled = compileUpdateInstanceInput(persisted, {
      ...reloadedDraft,
      environment: allClearedEnv,
    });
    const remainingNames = (allClearedCompiled.environment ?? []).map(
      (e) => e.name,
    );
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(remainingNames).not.toContain(envKey);
    }
    expect(remainingNames).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "HTTP_PROXY",
    ]);

    // 5. Defensive save compilation: even if a raw empty/whitespace mapping row existed in draft,
    //    compileUpdateInstanceInput omits it cleanly (never emits empty-string env vars).
    const whitespaceLeakDraft = {
      ...reloadedDraft,
      environment: [
        ...allClearedEnv,
        {
          rowId: "stale-empty",
          name: "ANTHROPIC_MODEL",
          sensitive: false,
          value: "   ",
          hasStoredSecret: false,
          secretMode: "keep" as const,
        },
      ],
    };
    const sanitized = compileUpdateInstanceInput(
      persisted,
      whitespaceLeakDraft,
    );
    expect(
      (sanitized.environment ?? []).some((e) => e.name === "ANTHROPIC_MODEL"),
    ).toBe(false);
  });
});

describe("Claude third-party presets — prefill, user override/clear, preset switch & account-mode cleanup", () => {
  test("prefills recommended model mappings for DeepSeek, Zhipu GLM, and Moonshot Kimi, supports user edit/clear, and clears stale mappings when switching to official/OpenRouter", () => {
    const claudePresets = PROVIDER_API_CREDENTIAL_BINDINGS.claude?.presets;
    expect(claudePresets).toBeDefined();
    const official = claudePresets?.find((p) => p.id === "anthropic-official");
    const openrouter = claudePresets?.find((p) => p.id === "claude-openrouter");
    const deepseek = claudePresets?.find((p) => p.id === "claude-deepseek");
    const zhipu = claudePresets?.find((p) => p.id === "claude-zhipu");
    const moonshot = claudePresets?.find((p) => p.id === "claude-moonshot");
    if (!official || !openrouter || !deepseek || !zhipu || !moonshot) {
      throw new Error("expected all 5 Claude presets");
    }

    // Start with an API key + unrelated custom env var.
    let rows: EnvVarDraftRow[] = upsertSecretEnvVar([], "ANTHROPIC_API_KEY", {
      hasStoredSecret: false,
      mode: "set",
      inputValue: "sk-third-party",
    });
    rows = upsertPlainEnvVar(rows, "CUSTOM_TAG", "keep-me");

    // 1. Selecting DeepSeek prefills Base URL and all 5 DeepSeek model mappings.
    rows = applyProviderPresetToEnv(rows, deepseek);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(readPlainEnvVar(rows, envKey).trim().length).toBeGreaterThan(0);
    }
    expect(readPlainEnvVar(rows, "ANTHROPIC_MODEL")).toBe("deepseek-chat");
    expect(readPlainEnvVar(rows, "ANTHROPIC_DEFAULT_OPUS_MODEL")).toBe(
      "deepseek-reasoner",
    );
    expect(inferProviderPresetFromEnv("claude", rows)?.id).toBe(
      "claude-deepseek",
    );

    // 2. User overrides Opus and clears Subagent while staying on DeepSeek preset.
    rows = upsertPlainEnvVar(
      rows,
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "deepseek-chat",
    );
    rows = upsertPlainEnvVar(rows, "CLAUDE_CODE_SUBAGENT_MODEL", "");
    expect(readPlainEnvVar(rows, "ANTHROPIC_DEFAULT_OPUS_MODEL")).toBe(
      "deepseek-chat",
    );
    expect(rows.some((r) => r.name === "CLAUDE_CODE_SUBAGENT_MODEL")).toBe(
      false,
    );
    expect(inferProviderPresetFromEnv("claude", rows)?.id).toBe(
      "claude-deepseek",
    );

    // 3. Switching to Zhipu GLM replaces mappings with Zhipu's recommended values.
    rows = applyProviderPresetToEnv(rows, zhipu);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe(
      "https://open.bigmodel.cn/api/anthropic",
    );
    expect(readPlainEnvVar(rows, "ANTHROPIC_MODEL")).toBe("glm-4.7");
    expect(readPlainEnvVar(rows, "ANTHROPIC_DEFAULT_HAIKU_MODEL")).toBe(
      "glm-4.5-air",
    );
    expect(readPlainEnvVar(rows, "CLAUDE_CODE_SUBAGENT_MODEL")).toBe(
      "glm-4.5-air",
    );
    expect(inferProviderPresetFromEnv("claude", rows)?.id).toBe("claude-zhipu");

    // 4. Switching to Moonshot Kimi replaces mappings with Kimi's recommended values.
    rows = applyProviderPresetToEnv(rows, moonshot);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe(
      "https://api.moonshot.cn/anthropic",
    );
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(readPlainEnvVar(rows, envKey)).toBe("kimi-k2.5");
    }
    expect(inferProviderPresetFromEnv("claude", rows)?.id).toBe(
      "claude-moonshot",
    );

    // 5. Switching to OpenRouter clears stale third-party model mappings (zero empty leftovers).
    rows = applyProviderPresetToEnv(rows, openrouter);
    expect(readPlainEnvVar(rows, "ANTHROPIC_BASE_URL")).toBe(
      "https://openrouter.ai/api",
    );
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(rows.some((r) => r.name === envKey)).toBe(false);
    }

    // 6. Switching from DeepSeek back to Anthropic Official clears Base URL AND all 5 model mappings.
    rows = applyProviderPresetToEnv(rows, deepseek);
    rows = applyProviderPresetToEnv(rows, official);
    expect(rows.some((r) => r.name === "ANTHROPIC_BASE_URL")).toBe(false);
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(rows.some((r) => r.name === envKey)).toBe(false);
    }
    // Custom unrelated env var and API key survive preset switches untouched.
    expect(readPlainEnvVar(rows, "CUSTOM_TAG")).toBe("keep-me");
    expect(rows.some((r) => r.name === "ANTHROPIC_API_KEY")).toBe(true);
  });

  test("clearManagedApiCredentials removes Claude model mappings on return to account mode while hasAnyManagedApiCredential checks credentials/URL only", () => {
    const claudeDefault = createDefaultBuiltinInstances().claude;
    if (!claudeDefault) throw new Error("expected default claude instance");

    // Bare model mapping without API key or Base URL does not force API key mode.
    const mappingOnlyRows = upsertPlainEnvVar(
      [],
      "ANTHROPIC_MODEL",
      "deepseek-chat",
    );
    expect(hasAnyManagedApiCredential("claude", mappingOnlyRows)).toBe(false);

    // Full API key + preset mappings -> API key mode, and switching back to Account mode clears all 7 managed keys.
    const deepseek = PROVIDER_API_CREDENTIAL_BINDINGS.claude?.presets.find(
      (p) => p.id === "claude-deepseek",
    );
    if (!deepseek) throw new Error("expected claude-deepseek");
    let rows = applyProviderPresetToEnv([], deepseek);
    rows = upsertSecretEnvVar(rows, "ANTHROPIC_API_KEY", {
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    rows = upsertPlainEnvVar(rows, "HTTP_PROXY", "http://127.0.0.1:7890");
    expect(hasAnyManagedApiCredential("claude", rows)).toBe(true);

    const cleared = clearManagedApiCredentials("claude", rows);
    expect(cleared.map((r) => r.name)).toEqual([
      "ANTHROPIC_API_KEY",
      "HTTP_PROXY",
    ]);
    expect(
      cleared.find((r) => r.name === "ANTHROPIC_API_KEY")?.secretMode,
    ).toBe("clear");
    for (const envKey of EXPECTED_MAPPING_ENV_KEYS) {
      expect(cleared.some((r) => r.name === envKey)).toBe(false);
    }
  });
});
