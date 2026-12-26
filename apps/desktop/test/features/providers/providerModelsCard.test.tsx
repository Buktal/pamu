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
import {
  AUTO_FOLD_MODEL_THRESHOLD,
  buildDeletedModelPatch,
  buildEditedModelPatch,
  buildQuickAddModelPatch,
  CustomModelInlineEditor,
  copyCapabilitiesFromRow,
  filterAndFoldModelRows,
  mergeProviderModelRows,
  ProviderModelsCardView,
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
    };
    const customOnly: CustomModelConfig = {
      id: "my-proxy-model",
      displayName: "Proxy Model",
      supportsVision: false,
      effortLevels: ["medium"],
      defaultEffort: "medium",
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
    expect(editorHtml).toMatch(
      /data-variant="outline"[^>]*data-testid="custom-model-save-button"/,
    );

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
