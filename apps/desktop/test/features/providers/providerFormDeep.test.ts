/**
 * Unit and SSR rendering tests for the C19 Provider Forms deep modules:
 * - `SecretField` pure transitions, 3-state patch compilation, and zero-echo SSR across default & compact modes.
 * - `AcpCommandArgsEditor` pure argv mutations and verbatim rendering in Edit (framed) & Add (compact) modes.
 * - `providerFieldSchema` completeness and Add/Edit validation & compilation parity across all 6 providers.
 * - `ProviderConfigFields`, `ProviderEnvVarsEditor`, `ProviderConfigForm` dirty/reset state, and `AddProviderInstanceDialogBody`.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type { ProviderInstanceConfig, ProviderKind } from "@pamu/contracts";
import {
  beginReplaceSecret,
  cancelSecretEdit,
  compileSecretFieldPatch,
  createSecretFieldDraft,
  markClearSecret,
  SecretField,
  updateSecretInputValue,
} from "@/components/secret-field";
import {
  AcpCommandArgsEditor,
  appendLiteralArg,
  moveLiteralArg,
  removeLiteralArg,
  updateLiteralArg,
} from "@/features/providers/config/AcpCommandArgsEditor";
import { ProviderConfigFields } from "@/features/providers/config/ProviderConfigFields";
import { ProviderConfigForm } from "@/features/providers/config/ProviderConfigForm";
import { ProviderEnvVarsEditor } from "@/features/providers/config/ProviderEnvVarsEditor";
import {
  buildProviderConfigFromDraft,
  compileCreateInstanceInput,
  createInitialAddDraft,
  createInstanceFormDraft,
  getProviderAddFields,
  getProviderEditConfigFields,
  getProviderExecutableField,
  PROVIDER_FIELD_SCHEMA,
  validateAddInstanceDraft,
  validateEditInstanceDraft,
} from "@/features/providers/config/providerFieldSchema";
import { AddProviderInstanceDialogBody } from "@/features/providers/dialogs/AddProviderInstanceDialog";
import { ProviderSaveBar } from "@/features/providers/ProviderDetailSection";
import {
  ALL_PROVIDER_IDS,
  createDefaultProviderConfig,
  PROVIDER_UI_CATALOG,
} from "@/features/providers/providerDescriptorUi";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import { deriveProviderReadiness } from "@/features/providers/status/providerReadiness";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

// Builds a minimal ProviderInstanceState fixture for deterministic form SSR tests.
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
        executablePath: "/usr/local/bin/agent",
        auth: { status: "authenticated", label: "Active", account: "dev@co" },
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    }),
    capabilities: DEFAULT_PROVIDER_CAPABILITIES[instance.providerKind],
    capabilitiesNegotiated: false,
    isProbing: false,
    isDefault: instance.builtinDefault,
  };
}

describe("SecretField deep module — pure transitions and 3-state zero-echo SSR", () => {
  test("executes keep -> set -> clear -> keep transitions and compiles SecretFieldPatch accurately", () => {
    const initial = createSecretFieldDraft("sec_stored_ref");
    expect(initial).toEqual({
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    expect(compileSecretFieldPatch(initial)).toEqual({ action: "keep" });

    // Begin replace clears buffer and stays safe (`keep`) if user leaves input blank.
    const replacing = beginReplaceSecret(initial);
    expect(replacing).toEqual({
      hasStoredSecret: true,
      mode: "set",
      inputValue: "",
    });
    expect(compileSecretFieldPatch(replacing)).toEqual({ action: "keep" });

    // Typing a new secret compiles to `set` with trimmed value.
    const typed = updateSecretInputValue(replacing, "  new-token-value  ");
    expect(typed.mode).toBe("set");
    expect(typed.inputValue).toBe("  new-token-value  ");
    expect(compileSecretFieldPatch(typed)).toEqual({
      action: "set",
      value: "new-token-value",
    });

    // Marking clear wipes inputValue and compiles to `clear`.
    const cleared = markClearSecret(typed);
    expect(cleared).toEqual({
      hasStoredSecret: true,
      mode: "clear",
      inputValue: "",
    });
    expect(compileSecretFieldPatch(cleared)).toEqual({ action: "clear" });

    // Cancelling returns to untouched `keep` mode.
    const cancelled = cancelSecretEdit(cleared);
    expect(cancelled).toEqual({
      hasStoredSecret: true,
      mode: "keep",
      inputValue: "",
    });
    expect(compileSecretFieldPatch(cancelled)).toEqual({ action: "keep" });

    // Without a stored secret, blank `set` compiles to `clear`.
    const emptyUnstored = updateSecretInputValue(
      createSecretFieldDraft(null),
      "   ",
    );
    expect(compileSecretFieldPatch(emptyUnstored)).toEqual({ action: "clear" });
  });

  test("renders keep, clear, and set states in default and compact modes without echoing stored secrets", () => {
    const storedKeep = createSecretFieldDraft("sec_never_echo_me");
    const keepHtml = renderToStaticMarkup(
      createElement(SecretField, {
        label: "API Key",
        draft: storedKeep,
        maskedBadgeTestId: "secret-keep-badge",
        replaceTestId: "secret-replace-btn",
        clearTestId: "secret-clear-btn",
        onChange: () => {},
      }),
    );
    expect(keepHtml).toContain("secret-keep-badge");
    expect(keepHtml).toContain("secret-replace-btn");
    expect(keepHtml).toContain("secret-clear-btn");
    expect(keepHtml).not.toContain("sec_never_echo_me");
    expect(keepHtml).not.toContain('type="password"');

    const clearHtml = renderToStaticMarkup(
      createElement(SecretField, {
        label: "API Key",
        draft: markClearSecret(storedKeep),
        clearPendingTestId: "secret-clear-alert",
        keepTestId: "secret-undo-btn",
        onChange: () => {},
      }),
    );
    expect(clearHtml).toContain("secret-clear-alert");
    expect(clearHtml).toContain("secret-undo-btn");
    expect(clearHtml).toContain('role="alert"');

    const setHtml = renderToStaticMarkup(
      createElement(SecretField, {
        compact: true,
        draft: beginReplaceSecret(storedKeep),
        inputTestId: "secret-input",
        toggleRevealTestId: "secret-toggle-reveal",
        keepTestId: "secret-cancel-replace",
        onChange: () => {},
      }),
    );
    expect(setHtml).toContain('data-testid="secret-input"');
    expect(setHtml).toContain('type="password"');
    expect(setHtml).toContain('data-testid="secret-toggle-reveal"');
    expect(setHtml).toContain('data-testid="secret-cancel-replace"');
  });
});

describe("AcpCommandArgsEditor — literal argv operations and shared SSR modes", () => {
  test("mutates literal argv entries verbatim without shell-splitting", () => {
    const step1 = appendLiteralArg([]);
    expect(step1).toEqual([""]);
    const step2 = updateLiteralArg(step1, 0, "--profile=team alpha");
    const step3 = updateLiteralArg(
      appendLiteralArg(step2),
      1,
      "arg with 'quotes' and spaces",
    );
    expect(step3).toEqual([
      "--profile=team alpha",
      "arg with 'quotes' and spaces",
    ]);

    const moved = moveLiteralArg(step3, 1, -1);
    expect(moved).toEqual([
      "arg with 'quotes' and spaces",
      "--profile=team alpha",
    ]);
    // Out-of-bounds move is a safe no-op.
    expect(moveLiteralArg(moved, 0, -1)).toEqual(moved);
    expect(removeLiteralArg(moved, 0)).toEqual(["--profile=team alpha"]);
  });

  test("renders framed edit mode with reorder controls and compact add mode without reorder controls", () => {
    const editHtml = renderToStaticMarkup(
      createElement(AcpCommandArgsEditor, {
        args: ["--mode", "stdio with spaces"],
        framed: true,
        allowReorder: true,
        addButtonTestId: "acp-add-arg-button",
        inputTestIdPrefix: "acp-arg-input",
        onChange: () => {},
      }),
    );
    expect(editHtml).toContain("acp-add-arg-button");
    expect(editHtml).toContain("acp-arg-input-0");
    expect(editHtml).toContain("acp-arg-input-1");
    expect(editHtml).toContain("stdio with spaces");

    const addHtml = renderToStaticMarkup(
      createElement(AcpCommandArgsEditor, {
        args: ["--acp"],
        framed: false,
        allowReorder: false,
        showHint: false,
        showEmptyHint: false,
        addButtonTestId: "add-acp-arg-button",
        inputTestIdPrefix: "add-acp-arg-input",
        onChange: () => {},
      }),
    );
    expect(addHtml).toContain("add-acp-arg-button");
    expect(addHtml).toContain("add-acp-arg-input-0");
    expect(addHtml).toContain("--acp");
  });
});

describe("providerFieldSchema — 6-provider completeness and Add/Edit parity", () => {
  test("declares schemas for all 6 drivers with matching Add/Edit validation rules", () => {
    expect(Object.keys(PROVIDER_FIELD_SCHEMA).sort()).toEqual(
      [...ALL_PROVIDER_IDS].sort(),
    );

    // Executable field differs only for Generic ACP (`commandPath`, required).
    for (const driver of ALL_PROVIDER_IDS) {
      const exec = getProviderExecutableField(driver);
      if (driver === "acp") {
        expect(exec.id).toBe("commandPath");
        expect(exec.required).toBe(true);
        expect(exec.showInAdd).toBe(true);
      } else {
        expect(exec.id).toBe("binaryPath");
        expect(exec.required).toBeFalsy();
        expect(exec.showInAdd).toBe(false);
      }
    }

    // Add dialog shortcut fields match each driver's schema declaration.
    expect(getProviderAddFields("claude").map((f) => f.id)).toEqual([
      "homePath",
    ]);
    expect(getProviderAddFields("codex").map((f) => f.id)).toEqual([
      "homePath",
    ]);
    expect(getProviderAddFields("opencode").map((f) => f.id)).toEqual([
      "serverUrl",
    ]);
    expect(getProviderAddFields("acp").map((f) => f.id)).toEqual([
      "commandPath",
      "commandArgs",
    ]);
    expect(getProviderAddFields("antigravity")).toEqual([]);
    expect(getProviderAddFields("pi")).toEqual([]);

    // Edit config fields cover driver-specific config without leaking Antigravity auth fields.
    expect(getProviderEditConfigFields("antigravity")).toEqual([]);
    expect(getProviderEditConfigFields("codex").map((f) => f.id)).toEqual([
      "homePath",
      "shadowHomePath",
    ]);
    expect(getProviderEditConfigFields("opencode").map((f) => f.id)).toEqual([
      "serverUrl",
      "serverPassword",
    ]);
    expect(getProviderEditConfigFields("pi").map((f) => f.id)).toEqual([
      "launchArgs",
    ]);
    expect(getProviderEditConfigFields("acp").map((f) => f.id)).toEqual([
      "commandArgs",
      "authMethodId",
    ]);
  });

  test("enforces identical validation and normalization parity between Add and Edit flows", () => {
    // OpenCode invalid URL fails identically in Add and Edit.
    const badOcAdd = {
      ...createInitialAddDraft("opencode"),
      displayName: "Remote OC",
      serverUrl: "ws://invalid-scheme",
    };
    expect(validateAddInstanceDraft(badOcAdd, 5)).toBe(
      "provider.invalidServerUrl",
    );

    const ocInstance = createDefaultBuiltinInstances().opencode;
    if (!ocInstance) throw new Error("expected default opencode instance");
    const badOcEdit = {
      ...createInstanceFormDraft(ocInstance),
      serverUrl: "ws://invalid-scheme",
    };
    expect(validateEditInstanceDraft("opencode", badOcEdit)).toBe(
      "provider.invalidServerUrl",
    );

    // ACP blank commandPath fails identically in Add and Edit; valid commandPath + verbatim args compile identically.
    const badAcpAdd = {
      ...createInitialAddDraft("acp"),
      displayName: "Custom ACP",
      commandPath: "   ",
    };
    expect(validateAddInstanceDraft(badAcpAdd, 5)).toBe(
      "provider.acpCommandRequired",
    );

    const acpBase: ProviderInstanceConfig = {
      id: "acp-1",
      providerKind: "acp",
      displayName: "Custom ACP",
      accentColor: "cyan",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: createDefaultProviderConfig("acp"),
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };
    const badAcpEdit = createInstanceFormDraft(acpBase);
    expect(validateEditInstanceDraft("acp", badAcpEdit)).toBe(
      "provider.acpCommandRequired",
    );

    const goodAcpAdd = {
      ...badAcpAdd,
      commandPath: ' "/opt/bin/my-acp" ',
      commandArgs: ["--stdio", "hello world", ""],
    };
    expect(validateAddInstanceDraft(goodAcpAdd, 5)).toBeNull();
    const compiledAdd = compileCreateInstanceInput(goodAcpAdd);
    const compiledEdit = buildProviderConfigFromDraft(acpBase, {
      ...badAcpEdit,
      commandPath: ' "/opt/bin/my-acp" ',
      commandArgs: ["--stdio", "hello world", ""],
    });
    expect(compiledAdd.config).toEqual(compiledEdit);
  });
});

describe("Provider form components — SSR rendering across all 6 drivers & dirty state", () => {
  test("renders ProviderConfigFields cleanly for every driver", () => {
    const builtins = createDefaultBuiltinInstances();
    const instances: Record<ProviderKind, ProviderInstanceConfig> = {
      claude: builtins.claude as ProviderInstanceConfig,
      codex: builtins.codex as ProviderInstanceConfig,
      antigravity: builtins.antigravity as ProviderInstanceConfig,
      opencode: {
        ...(builtins.opencode as ProviderInstanceConfig),
        config: {
          providerKind: "opencode",
          binaryPath: null,
          serverUrl: "https://oc.internal:4096",
          serverPasswordSecretRef: "sec_oc_pw",
          customModels: [],
        },
      },
      pi: builtins.pi as ProviderInstanceConfig,
      acp: {
        id: "acp-custom",
        providerKind: "acp",
        displayName: "Local ACP",
        accentColor: "slate",
        enabled: true,
        builtinDefault: false,
        environment: [],
        config: {
          providerKind: "acp",
          source: "local",
          agentId: null,
          commandPath: "/usr/local/bin/my-acp",
          commandArgs: ["--acp", "--label=my agent"],
          authMethodId: "token",
          distribution: null,
          customModels: [],
        },
        lastPermissionMode: null,
        lastModelId: null,
        lastReasoningEffort: null,
        hiddenModels: [],
        favoriteModels: [],
        costMultiplierBps: null,
      },
    };

    const expectations: Record<ProviderKind, string[]> = {
      claude: ["provider-home-path-input"],
      codex: ["provider-home-path-input", "codex-shadow-home-input"],
      antigravity: [],
      opencode: [
        "opencode-server-url-input",
        "opencode-password-masked-badge",
        "opencode-password-replace",
        "opencode-password-clear",
      ],
      pi: ["pi-launch-args-input"],
      acp: [
        "acp-add-arg-button",
        "acp-arg-input-0",
        "acp-arg-input-1",
        "acp-auth-method-id-input",
      ],
    };

    for (const providerKind of ALL_PROVIDER_IDS) {
      const draft = createInstanceFormDraft(instances[providerKind]);
      const html = renderToStaticMarkup(
        createElement(ProviderConfigFields, {
          providerKind,
          draft,
          hostActionsAvailable: true,
          saving: false,
          urlInvalid: false,
          onDraftChange: () => {},
          onBrowseDirectory: async () => null,
        }),
      );
      if (providerKind === "antigravity") {
        expect(html).toBe("");
      } else {
        for (const testId of expectations[providerKind]) {
          expect(html).toContain(testId);
        }
      }
    }
  });

  test("renders ProviderEnvVarsEditor using shared compact SecretField for sensitive rows", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderEnvVarsEditor, {
        rows: [
          {
            rowId: "r-plain",
            name: "HTTP_PROXY",
            sensitive: false,
            value: "http://127.0.0.1:7890",
            hasStoredSecret: false,
            secretMode: "keep",
          },
          {
            rowId: "r-secret-stored",
            name: "API_TOKEN",
            sensitive: true,
            value: "",
            hasStoredSecret: true,
            secretMode: "keep",
          },
          {
            rowId: "r-secret-clear",
            name: "OLD_TOKEN",
            sensitive: true,
            value: "",
            hasStoredSecret: true,
            secretMode: "clear",
          },
        ],
        onChange: () => {},
      }),
    );

    expect(html).toContain("env-row-0");
    expect(html).toContain("http://127.0.0.1:7890");
    expect(html).toContain("env-masked-badge-1");
    expect(html).toContain("env-replace-secret-1");
    expect(html).toContain("env-clear-secret-1");
    expect(html).toContain("env-keep-secret-2");
    expect(html).toContain('role="alert"');
  });

  test("keeps ProviderConfigForm free of floating save-bar chrome and renders docked ProviderSaveBar states cleanly", () => {
    const claudeInst = createDefaultBuiltinInstances().claude;
    if (!claudeInst) throw new Error("expected default claude instance");
    const cleanDraft = createInstanceFormDraft(claudeInst);

    const dirtyDraft = { ...cleanDraft, homePath: "/tmp/claude-work" };
    const formHtml = renderToStaticMarkup(
      createElement(ProviderConfigForm, {
        active: makeInstanceState(claudeInst),
        draft: dirtyDraft,
        isDirty: true,
        hostActionsAvailable: true,
        saving: false,
        onDraftChange: () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
      }),
    );
    expect(formHtml).not.toContain("provider-unsaved-badge");
    expect(formHtml).not.toContain("provider-save-bar");
    expect(formHtml).not.toContain("provider-reset-button");
    expect(formHtml).not.toContain("provider-save-button");
    expect(formHtml).not.toContain("sticky");

    const readyBarHtml = renderToStaticMarkup(
      createElement(ProviderSaveBar, {
        saving: false,
        canSave: true,
        onSave: async () => {},
        onResetDraft: () => {},
      }),
    );
    expect(readyBarHtml).toContain("provider-unsaved-badge");
    expect(readyBarHtml).toContain("provider-save-bar");
    expect(readyBarHtml).toContain("<section");
    expect(readyBarHtml).toContain("aria-label=");
    expect(readyBarHtml).toContain("shrink-0");
    expect(readyBarHtml).not.toContain("sticky");
    expect(readyBarHtml).not.toMatch(
      /data-testid="provider-reset-button"[^>]*disabled=""|disabled=""[^>]*data-testid="provider-reset-button"/,
    );
    expect(readyBarHtml).not.toMatch(
      /data-testid="provider-save-button"[^>]*disabled=""|disabled=""[^>]*data-testid="provider-save-button"/,
    );
    expect(readyBarHtml).toMatch(
      /data-variant="default"[^>]*data-testid="provider-save-button"|data-testid="provider-save-button"[^>]*data-variant="default"/,
    );

    const invalidBarHtml = renderToStaticMarkup(
      createElement(ProviderSaveBar, {
        saving: false,
        canSave: false,
        onSave: async () => {},
        onResetDraft: () => {},
      }),
    );
    expect(invalidBarHtml).toMatch(
      /data-testid="provider-save-button"[^>]*disabled=""|disabled=""[^>]*data-testid="provider-save-button"/,
    );
    expect(invalidBarHtml).not.toMatch(
      /data-testid="provider-reset-button"[^>]*disabled=""|disabled=""[^>]*data-testid="provider-reset-button"/,
    );

    const savingBarHtml = renderToStaticMarkup(
      createElement(ProviderSaveBar, {
        saving: true,
        canSave: true,
        onSave: async () => {},
        onResetDraft: () => {},
      }),
    );
    expect(savingBarHtml).toMatch(
      /data-testid="provider-reset-button"[^>]*disabled=""|disabled=""[^>]*data-testid="provider-reset-button"/,
    );
    expect(savingBarHtml).toMatch(
      /data-testid="provider-save-button"[^>]*disabled=""|disabled=""[^>]*data-testid="provider-save-button"/,
    );
  });

  test("renders schema-driven AddProviderInstanceDialogBody with shared AcpCommandArgsEditor for ACP", () => {
    const html = renderToStaticMarkup(
      createElement(AddProviderInstanceDialogBody, {
        existingInstanceCount: 5,
        draft: {
          ...createInitialAddDraft("acp"),
          displayName: "My Local ACP",
          commandPath: "/opt/acp",
          commandArgs: ["--stdio", "spaced arg"],
        },
        submitting: false,
        visibleError: null,
        onSelectProvider: () => {},
        onDraftChange: () => {},
        onClose: () => {},
        onSubmit: () => {},
      }),
    );
    expect(html).toContain("add-acp-command-input");
    expect(html).toContain("acp-command-args-editor");
    expect(html).toContain("add-acp-arg-button");
    expect(html).toContain("add-acp-arg-input-0");
    expect(html).toContain("add-acp-arg-input-1");
    expect(html).toContain("spaced arg");
  });
});
