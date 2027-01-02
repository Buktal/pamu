/**
 * Unit and SSR rendering tests for the Agent Management Models card workbench, pure model-list
 * helpers, flat equal-citizen `ProviderListCard`, and chat picker `applyInstanceModelPreferences`.
 */

import { describe, expect, test } from "bun:test";
import type {
  CustomModelConfig,
  ModelInfo,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { ProviderConfigForm } from "@/features/providers/config/ProviderConfigForm";
import { createInstanceFormDraft } from "@/features/providers/config/providerFieldSchema";
import {
  AUTO_FOLD_MODEL_THRESHOLD,
  buildDeletedModelPatch,
  buildEditedModelPatch,
  buildQuickAddModelPatch,
  CustomModelInlineEditor,
  compileCustomModelPricingDraft,
  copyCapabilitiesFromRow,
  createCustomModelPricingDraft,
  filterAndFoldModelRows,
  formatNanodollarsToUsdPerMillion,
  mergeProviderModelRows,
  ProviderModelsCardView,
  parseUsdPerMillionToNanodollars,
  resolveCustomModelDefaultEffort,
  toggleCustomModelEffort,
  toggleModelPreferenceId,
  validateCustomModelEdit,
  validateNewCustomModelId,
} from "@/features/providers/models";
import { ProviderModelsQuickAdd } from "@/features/providers/models/ProviderModelsQuickAdd";
import { ProviderDetailHeader } from "@/features/providers/ProviderDetailHeader";
import { ProviderListCard } from "@/features/providers/ProviderListCard";
import { PROVIDER_UI_CATALOG } from "@/features/providers/providerDescriptorUi";
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  type ProviderInstanceState,
} from "@/features/providers/status";
import { applyInstanceModelPreferences } from "@/features/threads/composer-catalog/modelCatalogUtils";
import i18n from "@/i18n";

function makeModel(
  id: string,
  displayName = id,
  overrides?: Partial<ModelInfo>,
): ModelInfo {
  return {
    id,
    displayName,
    description: null,
    supportsVision: false,
    effortLevels: [],
    defaultEffort: null,
    contextWindow: null,
    ...overrides,
  };
}

function makeInstance(
  overrides?: Partial<ProviderInstanceConfig> & {
    customModels?: CustomModelConfig[];
  },
): ProviderInstanceConfig {
  return {
    id: overrides?.id ?? "claude-1",
    providerKind: overrides?.providerKind ?? "claude",
    displayName: overrides?.displayName ?? "Claude Code",
    accentColor: overrides?.accentColor ?? "orange",
    enabled: overrides?.enabled ?? true,
    builtinDefault: overrides?.builtinDefault ?? true,
    environment: overrides?.environment ?? [],
    config: overrides?.config ?? {
      providerKind: "claude",
      binaryPath: null,
      homePath: null,
      customModels: overrides?.customModels ?? [],
    },
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
    hiddenModels: overrides?.hiddenModels ?? [],
    favoriteModels: overrides?.favoriteModels ?? [],
    costMultiplierBps: overrides?.costMultiplierBps ?? null,
  };
}

function makeInstanceState(
  instance: ProviderInstanceConfig,
  isDefault = false,
): ProviderInstanceState {
  return {
    instance,
    meta: PROVIDER_UI_CATALOG[instance.providerKind],
    configuredPath: null,
    readiness: {
      kind: "ready",
      cliAvailable: true,
      canEnterWorkbench: true,
      version: "1.2.3",
      executablePath: "/usr/local/bin/claude",
      errorReason: null,
      auth: { status: "authenticated", label: null, account: null },
      diagnostics: [],
      authMethods: [],
      negotiatedCapabilities: null,
    },
    capabilities: DEFAULT_PROVIDER_CAPABILITIES[instance.providerKind],
    capabilitiesNegotiated: false,
    isProbing: false,
    isDefault,
  };
}

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>{node}</I18nextProvider>,
  );
}

describe("ProviderModelsCard helpers — merge, fold, validation, and patch builders", () => {
  test("merges discovered and custom models, overrides matching IDs, and orders favorites", () => {
    const customOverride: CustomModelConfig = {
      id: "Claude-Sonnet-4",
      displayName: "Sonnet Custom",
      supportsVision: true,
      effortLevels: ["low", "high"],
      defaultEffort: "high",
      pricing: { mode: "catalog" },
    };
    const customOnly: CustomModelConfig = {
      id: "my-proxy-model",
      displayName: "Proxy Model",
      supportsVision: false,
      effortLevels: ["medium"],
      defaultEffort: "medium",
      pricing: { mode: "free" },
    };
    const instance = makeInstance({
      customModels: [customOverride, customOnly],
      hiddenModels: ["claude-haiku-3"],
      favoriteModels: ["my-proxy-model", "claude-sonnet-4"],
    });
    const rows = mergeProviderModelRows({
      instance,
      discoveredModels: [
        makeModel("claude-haiku-3", "Haiku 3"),
        makeModel("claude-sonnet-4", "Sonnet 4", {
          supportsVision: false,
          effortLevels: [],
        }),
      ],
    });

    expect(rows.map((r) => r.id)).toEqual([
      "my-proxy-model",
      "Claude-Sonnet-4",
      "claude-haiku-3",
    ]);
    expect(rows[0]?.isFavorite).toBe(true);
    expect(rows[1]?.isCustom).toBe(true);
    expect(rows[1]?.displayName).toBe("Sonnet Custom");
    expect(rows[1]?.supportsVision).toBe(true);
    expect(rows[1]?.effortLevels).toEqual(["low", "high"]);
    expect(rows[2]?.isHidden).toBe(true);
  });

  test("activates search and folds rows strictly past AUTO_FOLD_MODEL_THRESHOLD", () => {
    const instance = makeInstance();
    const discovered = Array.from({ length: 10 }, (_, idx) =>
      makeModel(`model-${idx + 1}`, `Model ${idx + 1}`),
    );
    const rows = mergeProviderModelRows({
      instance,
      discoveredModels: discovered,
    });

    const folded = filterAndFoldModelRows({
      rows,
      query: "",
      showAll: false,
    });
    expect(folded.shouldShowSearch).toBe(true);
    expect(folded.visible).toHaveLength(AUTO_FOLD_MODEL_THRESHOLD);
    expect(folded.hiddenFoldCount).toBe(2);

    const expanded = filterAndFoldModelRows({
      rows,
      query: "",
      showAll: true,
    });
    expect(expanded.visible).toHaveLength(10);
    expect(expanded.hiddenFoldCount).toBe(0);

    const searched = filterAndFoldModelRows({
      rows,
      query: "model-10",
      showAll: false,
    });
    expect(searched.isFiltering).toBe(true);
    expect(searched.visible.map((r) => r.id)).toEqual(["model-10"]);
    expect(searched.hiddenFoldCount).toBe(0);

    // Search stays visible while filtering even if deletions drop total rows to <= 8.
    const trappedPrevented = filterAndFoldModelRows({
      rows: rows.slice(0, 5),
      query: "model-2",
      showAll: false,
    });
    expect(trappedPrevented.shouldShowSearch).toBe(true);
    expect(trappedPrevented.isFiltering).toBe(true);

    // Shared default-effort helper covers empty, matched, and fallback cases.
    expect(resolveCustomModelDefaultEffort([], "high")).toBeNull();
    expect(resolveCustomModelDefaultEffort(["low", "high"], "high")).toBe(
      "high",
    );
    expect(resolveCustomModelDefaultEffort(["low", "high"], "max")).toBe("low");
  });

  test("validates new custom model IDs and inline edits including reserved and 64-cap limits", () => {
    const existing = mergeProviderModelRows({
      instance: makeInstance({
        customModels: [
          {
            id: "custom-a",
            displayName: "Custom A",
            supportsVision: false,
            effortLevels: [],
            defaultEffort: null,
            pricing: { mode: "catalog" },
          },
        ],
      }),
      discoveredModels: [makeModel("cli-model", "CLI Model")],
    });

    expect(validateNewCustomModelId("   ", existing, 1)).toBe("emptyId");
    expect(validateNewCustomModelId("Default", existing, 1)).toBe("reservedId");
    expect(validateNewCustomModelId("CLI-MODEL", existing, 1)).toBe(
      "duplicateId",
    );
    expect(validateNewCustomModelId("new-id", existing, 64)).toBe(
      "limitReached",
    );
    expect(validateNewCustomModelId("new-id", existing, 1)).toBeNull();

    expect(
      validateCustomModelEdit(
        "custom-a",
        {
          id: "custom-a",
          displayName: "Renamed Display",
          supportsVision: false,
          effortLevels: [],
          defaultEffort: null,
          pricing: { mode: "catalog" },
        },
        existing,
      ),
    ).toBeNull();
    expect(
      validateCustomModelEdit(
        "custom-a",
        {
          id: "cli-model",
          displayName: null,
          supportsVision: false,
          effortLevels: [],
          defaultEffort: null,
          pricing: { mode: "catalog" },
        },
        existing,
      ),
    ).toBe("duplicateId");
  });

  test("toggles effort chips, clones capabilities, toggles preferences, and builds CRUD patches", () => {
    const base: CustomModelConfig = {
      id: "custom-a",
      displayName: "Custom A",
      supportsVision: false,
      effortLevels: [],
      defaultEffort: null,
      pricing: { mode: "catalog" },
    };
    const withHigh = toggleCustomModelEffort(base, "high");
    expect(withHigh.effortLevels).toEqual(["high"]);
    expect(withHigh.defaultEffort).toBe("high");
    const withLow = toggleCustomModelEffort(withHigh, "low");
    expect(withLow.effortLevels).toEqual(["low", "high"]);
    const withoutHigh = toggleCustomModelEffort(withLow, "high");
    expect(withoutHigh.effortLevels).toEqual(["low"]);
    expect(withoutHigh.defaultEffort).toBe("low");

    const source = mergeProviderModelRows({
      instance: makeInstance(),
      discoveredModels: [
        makeModel("src", "Source", {
          supportsVision: true,
          effortLevels: ["medium", "xhigh"],
          defaultEffort: "xhigh",
        }),
      ],
    })[0];
    if (!source) throw new Error("expected source model row");
    const cloned = copyCapabilitiesFromRow(base, source);
    expect(cloned.supportsVision).toBe(true);
    expect(cloned.effortLevels).toEqual(["medium", "xhigh"]);
    expect(cloned.defaultEffort).toBe("xhigh");

    expect(toggleModelPreferenceId(["a"], "A", false)).toEqual([]);
    expect(toggleModelPreferenceId(["a"], "b", true)).toEqual(["a", "b"]);

    const instance = makeInstance({
      customModels: [base],
      hiddenModels: ["custom-a"],
      favoriteModels: ["Custom-A"],
    });
    const added = buildQuickAddModelPatch(instance, " new-model ");
    expect(added.config?.customModels.map((m) => m.id)).toEqual([
      "custom-a",
      "new-model",
    ]);

    const renamed = buildEditedModelPatch(instance, "custom-a", {
      ...base,
      id: "custom-b",
    });
    expect(renamed.hiddenModels).toEqual(["custom-b"]);
    expect(renamed.favoriteModels).toEqual(["custom-b"]);

    const deleted = buildDeletedModelPatch(instance, "custom-a");
    expect(deleted.config?.customModels).toEqual([]);
    expect(deleted.hiddenModels).toEqual([]);
    expect(deleted.favoriteModels).toEqual([]);
  });
});

describe("ProviderModelsCardView, CustomModelInlineEditor, and ProviderListCard SSR", () => {
  test("renders favorites/all groups, fold toggle past 8 models, and custom overflow menu only for custom rows", async () => {
    await i18n.changeLanguage("zh-CN");
    const customEntry: CustomModelConfig = {
      id: "my-custom",
      displayName: "My Custom",
      supportsVision: true,
      effortLevels: ["high"],
      defaultEffort: "high",
      pricing: { mode: "catalog" },
    };
    const instance = makeInstance({
      customModels: [customEntry],
      favoriteModels: ["my-custom"],
    });
    const discovered = Array.from({ length: 9 }, (_, idx) =>
      makeModel(`cli-${idx + 1}`, `CLI ${idx + 1}`),
    );

    const html = renderWithI18n(
      <ProviderModelsCardView
        instance={instance}
        discoveredModels={discovered}
        isLoadingCatalog={false}
        isRefreshingCatalog={false}
        canRefreshCatalog={true}
        saving={false}
        onRefreshCatalog={() => {}}
        onUpdate={async () => null}
      />,
    );
    expect(html).toContain("收藏");
    expect(html).toContain("全部");
    expect(html).toContain("provider-models-search");
    expect(html).toContain('role="searchbox"');
    expect(html).toContain('autoComplete="off"');
    expect(html).toMatch(
      /data-variant="outline"[^>]*data-testid="provider-models-refresh"/,
    );
    expect(html).toContain("provider-models-fold-toggle");
    expect(html).toContain("provider-model-custom-tag");
    expect(html).toContain('data-testid="provider-model-menu-my-custom"');
    expect(html).not.toContain('data-testid="provider-model-menu-cli-1"');

    const emptyHtml = renderWithI18n(
      <ProviderModelsCardView
        instance={makeInstance()}
        discoveredModels={[]}
        isLoadingCatalog={false}
        isRefreshingCatalog={false}
        canRefreshCatalog={false}
        saving={false}
        onRefreshCatalog={() => {}}
        onUpdate={async () => null}
      />,
    );
    expect(emptyHtml).toContain("provider-models-empty");

    const allRows = mergeProviderModelRows({
      instance,
      discoveredModels: [makeModel("cli-1", "CLI 1")],
    });
    const editorHtml = renderWithI18n(
      <CustomModelInlineEditor
        entry={customEntry}
        allRows={allRows}
        saving={false}
        onSave={async () => {}}
        onCancel={() => {}}
      />,
    );
    expect(editorHtml).toContain("custom-model-display-name-input");
    expect(editorHtml).toContain("custom-model-id-input");
    expect(editorHtml).toContain("custom-model-effort-high");
    expect(editorHtml).toContain("custom-model-vision-switch");
    expect(editorHtml).toContain("custom-model-copy-capabilities-select");
    expect(editorHtml).toContain("custom-model-pricing-controls");
    expect(editorHtml).toContain("custom-model-pricing-mode-catalog");
    expect(editorHtml).toContain("custom-model-pricing-mode-free");
    expect(editorHtml).toContain("custom-model-pricing-mode-custom");
    expect(editorHtml).toMatch(
      /data-variant="outline"[^>]*data-testid="custom-model-save-button"/,
    );

    const customPricedEditorHtml = renderWithI18n(
      <CustomModelInlineEditor
        entry={{
          ...customEntry,
          pricing: {
            mode: "custom",
            inputNanodollarsPerMillion: 3_000_000_000,
            outputNanodollarsPerMillion: 15_000_000_000,
            cacheReadNanodollarsPerMillion: 300_000_000,
            cacheWriteNanodollarsPerMillion: 3_750_000_000,
          },
        }}
        allRows={allRows}
        saving={false}
        onSave={async () => {}}
        onCancel={() => {}}
      />,
    );
    expect(customPricedEditorHtml).toContain("custom-model-price-input");
    expect(customPricedEditorHtml).toContain('value="3"');
    expect(customPricedEditorHtml).toContain("custom-model-price-output");
    expect(customPricedEditorHtml).toContain('value="15"');
    expect(customPricedEditorHtml).toContain("custom-model-price-cache-read");
    expect(customPricedEditorHtml).toContain('value="0.3"');
    expect(customPricedEditorHtml).toContain("custom-model-price-cache-write");
    expect(customPricedEditorHtml).toContain('value="3.75"');

    const quickAddHtml = renderWithI18n(
      <ProviderModelsQuickAdd
        inputRef={createRef<HTMLInputElement>()}
        value=""
        error="limitReached"
        saving={false}
        onChange={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(quickAddHtml).toMatch(
      /data-variant="outline"[^>]*data-testid="custom-model-quick-add-submit"/,
    );
    expect(quickAddHtml).toContain("64");

    // Quick-add input stays readonly (not disabled) while saving so continuous Enter focus survives.
    const savingQuickAddHtml = renderWithI18n(
      <ProviderModelsQuickAdd
        inputRef={createRef<HTMLInputElement>()}
        value="gpt-5"
        error={null}
        saving={true}
        onChange={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(savingQuickAddHtml).toMatch(
      /<input[^>]*readOnly=""[^>]*data-testid="custom-model-input"/,
    );
    expect(savingQuickAddHtml).not.toMatch(
      /<input[^>]*disabled=""[^>]*data-testid="custom-model-input"/,
    );

    const agyState = makeInstanceState(
      makeInstance({
        id: "antigravity",
        providerKind: "antigravity",
        displayName: "Google Antigravity",
        config: {
          providerKind: "antigravity",
          binaryPath: null,
          authMethod: "oauth-personal",
          apiKeySecretRef: null,
          gcpProject: null,
          gcpLocation: null,
          customModels: [],
        },
      }),
    );
    const unrenamedHeader = renderWithI18n(
      <ProviderDetailHeader
        active={agyState}
        displayName="Google Antigravity"
        accentColor="blue"
        onDisplayNameChange={() => {}}
        onAccentColorChange={() => {}}
        onToggleEnabled={() => {}}
        onSetDefault={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(unrenamedHeader).not.toContain(">Antigravity<");

    const renamedHeader = renderWithI18n(
      <ProviderDetailHeader
        active={agyState}
        displayName="Work AGY"
        accentColor="blue"
        onDisplayNameChange={() => {}}
        onAccentColorChange={() => {}}
        onToggleEnabled={() => {}}
        onSetDefault={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(renamedHeader).toContain(">Antigravity<");
  });

  test("renders flat equal-citizen ProviderListCard rows and dashed empty state", async () => {
    await i18n.changeLanguage("zh-CN");
    const claude = makeInstanceState(makeInstance({ id: "claude-a" }), true);
    claude.readiness.version = "2.1.347 (Claude Code)";
    const acp = makeInstanceState(
      makeInstance({
        id: "acp-custom",
        providerKind: "acp",
        displayName: "Local ACP",
        builtinDefault: false,
        config: {
          providerKind: "acp",
          source: "local",
          agentId: null,
          commandPath: "/usr/bin/acp",
          commandArgs: [],
          authMethodId: null,
          distribution: null,
          customModels: [],
        },
      }),
    );
    acp.readiness.version = "codex-cli 0.1.2";

    const listHtml = renderWithI18n(
      <ProviderListCard
        instances={[claude, acp]}
        atInstanceLimit={false}
        onConfigureInstance={() => {}}
        onToggleEnabled={() => {}}
        onOpenAddDialog={() => {}}
      />,
    );
    expect(listHtml).toContain("provider-list-card");
    expect(listHtml).toContain("provider-instance-row-claude-a");
    expect(listHtml).toContain("provider-instance-row-acp-custom");
    expect(listHtml).toContain("v2.1.347");
    expect(listHtml).not.toContain("v2.1.347 (Claude Code)");
    expect(listHtml).toContain("v0.1.2");
    expect(listHtml).not.toContain("vcodex-cli");
    expect(listHtml).not.toContain("内置智能体");
    expect(listHtml).not.toContain("自定义与扩展智能体");

    const emptyHtml = renderWithI18n(
      <ProviderListCard
        instances={[]}
        atInstanceLimit={false}
        onConfigureInstance={() => {}}
        onToggleEnabled={() => {}}
        onOpenAddDialog={() => {}}
      />,
    );
    expect(emptyHtml).toContain("provider-list-empty");
    expect(emptyHtml).toContain("provider-empty-add-button");
  });
});

describe("applyInstanceModelPreferences", () => {
  test("hides unchecked models, retains activeModelId, and pins favorites in order", () => {
    const models = [
      makeModel("m1", "Model 1"),
      makeModel("m2", "Model 2"),
      makeModel("m3", "Model 3"),
      makeModel("m4", "Model 4"),
    ];
    const result = applyInstanceModelPreferences(models, {
      hiddenModels: ["m2", "m3"],
      favoriteModels: ["m4", "m1"],
      activeModelId: "M2",
    });

    expect(result.models.map((m) => m.id)).toEqual(["m4", "m1", "m2"]);
    expect(result.favoriteIds.has("m4")).toBe(true);
    expect(result.favoriteIds.has("m1")).toBe(true);
    expect(result.favoriteIds.has("m2")).toBe(false);
  });
});

describe("Custom model 3-state pricing conversion and validation", () => {
  test("converts USD-per-1M-tokens cleanly to/from integer nanodollars without float drift", () => {
    expect(parseUsdPerMillionToNanodollars("3", { required: true })).toEqual({
      ok: true,
      value: 3_000_000_000,
    });
    expect(
      parseUsdPerMillionToNanodollars("0.0005", { required: true }),
    ).toEqual({
      ok: true,
      value: 500_000,
    });
    expect(parseUsdPerMillionToNanodollars("0", { required: true })).toEqual({
      ok: true,
      value: 0,
    });
    expect(
      parseUsdPerMillionToNanodollars("1000000", { required: true }),
    ).toEqual({
      ok: true,
      value: 1_000_000_000_000_000,
    });
    expect(parseUsdPerMillionToNanodollars("", { required: false })).toEqual({
      ok: true,
      value: null,
    });
    expect(parseUsdPerMillionToNanodollars("", { required: true })).toEqual({
      ok: false,
    });
    expect(parseUsdPerMillionToNanodollars("-1", { required: true })).toEqual({
      ok: false,
    });
    expect(
      parseUsdPerMillionToNanodollars("1000000.000000001", { required: true }),
    ).toEqual({
      ok: false,
    });
    expect(parseUsdPerMillionToNanodollars("abc", { required: false })).toEqual(
      {
        ok: false,
      },
    );

    expect(formatNanodollarsToUsdPerMillion(3_000_000_000)).toBe("3");
    expect(formatNanodollarsToUsdPerMillion(300_000_000)).toBe("0.3");
    expect(formatNanodollarsToUsdPerMillion(500_000)).toBe("0.0005");
    expect(formatNanodollarsToUsdPerMillion(0)).toBe("0");
    expect(formatNanodollarsToUsdPerMillion(null)).toBe("");
  });

  test("round-trips catalog, free, and custom pricing drafts and rejects invalid custom inputs", () => {
    expect(
      compileCustomModelPricingDraft(
        createCustomModelPricingDraft({ mode: "catalog" }),
      ),
    ).toEqual({ ok: true, value: { mode: "catalog" } });
    expect(
      compileCustomModelPricingDraft(
        createCustomModelPricingDraft({ mode: "free" }),
      ),
    ).toEqual({ ok: true, value: { mode: "free" } });

    const customPricing = {
      mode: "custom" as const,
      inputNanodollarsPerMillion: 2_500_000_000,
      outputNanodollarsPerMillion: 12_000_000_000,
      cacheReadNanodollarsPerMillion: 250_000_000,
      cacheWriteNanodollarsPerMillion: null,
    };
    const draft = createCustomModelPricingDraft(customPricing);
    expect(draft).toEqual({
      mode: "custom",
      inputUsdPerMillion: "2.5",
      outputUsdPerMillion: "12",
      cacheReadUsdPerMillion: "0.25",
      cacheWriteUsdPerMillion: "",
    });
    expect(compileCustomModelPricingDraft(draft)).toEqual({
      ok: true,
      value: customPricing,
    });
    expect(
      compileCustomModelPricingDraft({ ...draft, inputUsdPerMillion: "" }),
    ).toEqual({ ok: false });
    expect(
      compileCustomModelPricingDraft({
        ...draft,
        cacheReadUsdPerMillion: "-0.1",
      }),
    ).toEqual({ ok: false });
  });

  test("renders ProviderConfigForm billing multiplier input and inline validation error", async () => {
    await i18n.changeLanguage("en-US");
    const instance = makeInstance({ costMultiplierBps: 2_000 });
    const active = makeInstanceState(instance);
    const validDraft = createInstanceFormDraft(instance);
    const validHtml = renderWithI18n(
      <ProviderConfigForm
        active={active}
        draft={validDraft}
        hostActionsAvailable={false}
        saving={false}
        onDraftChange={() => {}}
        onBrowseExecutable={async () => null}
        onBrowseDirectory={async () => null}
      />,
    );
    expect(validHtml).toContain("provider-cost-multiplier-input");
    expect(validHtml).toContain('value="0.2"');
    expect(validHtml).not.toContain("provider-cost-multiplier-error");

    const invalidHtml = renderWithI18n(
      <ProviderConfigForm
        active={active}
        draft={{ ...validDraft, costMultiplier: "0.001" }}
        hostActionsAvailable={false}
        saving={false}
        onDraftChange={() => {}}
        onBrowseExecutable={async () => null}
        onBrowseDirectory={async () => null}
      />,
    );
    expect(invalidHtml).toContain("provider-cost-multiplier-error");
    expect(invalidHtml).toContain("0.01 and 100.0");
  });
});
