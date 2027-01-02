/**
 * Unit tests for Provider Instance form state, strict secret non-echo handling,
 * keep/set/clear SecretFieldPatch compilation, literal ACP commandArgs preservation,
 * and 64-instance ceiling validation.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderInstanceConfig } from "@pamu/contracts";
import { createToastCapture } from "#test/support/toastCapture";
import { compileSecretFieldPatch } from "@/components/secret-field";
import {
  formatCostMultiplierBpsInput,
  isInstanceDraftDirty,
  parseCostMultiplierInput,
  reconcileInstanceFormDraft,
} from "@/features/providers/config";
import {
  compileCreateInstanceInput,
  createInstanceFormDraft,
  validateAddInstanceDraft,
  validateEditInstanceDraft,
} from "@/features/providers/config/providerFieldSchema";
import {
  compileEnvVarPatches,
  compileUpdateInstanceInput,
  persistDraftBeforeAction,
} from "@/features/providers/config/providerFormModel";
import { MAX_PROVIDER_INSTANCES } from "@/features/providers/providerDescriptorUi";

describe("SecretFieldPatch zero-plaintext-echo invariant", () => {
  test("never echoes stored secret refs into form values and compiles keep/set/clear cleanly", () => {
    const opencodeInstance: ProviderInstanceConfig = {
      id: "opencode-remote",
      providerKind: "opencode",
      displayName: "Remote OpenCode",
      accentColor: "violet",
      enabled: true,
      builtinDefault: false,
      environment: [
        {
          name: "PUBLIC_FLAG",
          sensitive: false,
          value: "1",
          secretRef: null,
        },
        {
          name: "CUSTOM_TOKEN",
          sensitive: true,
          value: null,
          secretRef: "sec_opencode_env_token",
        },
      ],
      config: {
        providerKind: "opencode",
        binaryPath: null,
        serverUrl: "https://opencode.internal:4096",
        serverPasswordSecretRef: "sec_opencode_server_pw",
        customModels: [
          {
            id: "gpt-5",
            displayName: "GPT-5",
            supportsVision: true,
            effortLevels: ["low", "medium", "high"],
            defaultEffort: "medium",
            pricing: { mode: "catalog" },
          },
        ],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };

    const draft = createInstanceFormDraft(opencodeInstance);
    // Zero plaintext or secretRef leakage into input buffers!
    expect(draft.serverPassword.hasStoredSecret).toBe(true);
    expect(draft.serverPassword.mode).toBe("keep");
    expect(draft.serverPassword.inputValue).toBe("");
    expect(draft.environment[1]?.hasStoredSecret).toBe(true);
    expect(draft.environment[1]?.value).toBe("");

    // Default unchanged submit preserves existing stored secrets (`keep`).
    const unchanged = compileUpdateInstanceInput(opencodeInstance, draft);
    expect(unchanged.serverPassword).toEqual({ action: "keep" });
    expect(unchanged.environment).toEqual([
      { name: "PUBLIC_FLAG", sensitive: false, value: "1", secret: null },
      {
        name: "CUSTOM_TOKEN",
        sensitive: true,
        value: null,
        secret: { action: "keep" },
      },
    ]);

    // Overwriting secret compiles to `set` with new value; clearing compiles to `clear`.
    expect(
      compileSecretFieldPatch({
        hasStoredSecret: true,
        mode: "set",
        inputValue: "new-secret-pw",
      }),
    ).toEqual({ action: "set", value: "new-secret-pw" });

    expect(
      compileSecretFieldPatch({
        hasStoredSecret: true,
        mode: "clear",
        inputValue: "",
      }),
    ).toEqual({ action: "clear" });

    const envClear = compileEnvVarPatches([
      {
        rowId: "r1",
        name: "CUSTOM_TOKEN",
        sensitive: true,
        value: "",
        hasStoredSecret: true,
        secretMode: "clear",
      },
    ]);
    expect(envClear[0]?.secret).toEqual({ action: "clear" });
    expect(envClear[0]?.value).toBeNull();
  });
});

describe("Generic ACP literal commandArgs and Add Instance 64-cap validation", () => {
  test("preserves literal ACP commandArgs with spaces verbatim without shell-splitting", () => {
    const payload = compileCreateInstanceInput({
      providerKind: "acp",
      displayName: "My ACP Agent",
      accentColor: "cyan",
      commandPath: '  "/opt/agents/my-acp"  ',
      commandArgs: ["--mode", "acp --with spaces", "--config=/path/with space"],
      serverUrl: "",
      homePath: "",
    });
    expect(payload.config.providerKind).toBe("acp");
    if (payload.config.providerKind === "acp") {
      expect(payload.config.source).toBe("local");
      expect(payload.config.commandPath).toBe("/opt/agents/my-acp");
      expect(payload.config.commandArgs).toEqual([
        "--mode",
        "acp --with spaces",
        "--config=/path/with space",
      ]);
    }
  });

  test("allows instance #64 and rejects #65 with explicit limit error", () => {
    const baseDraft = {
      providerKind: "claude" as const,
      displayName: "Claude Extra",
      accentColor: "blue" as const,
      commandPath: "",
      commandArgs: [],
      serverUrl: "",
      homePath: "/tmp/claude-extra",
    };

    expect(
      validateAddInstanceDraft(baseDraft, MAX_PROVIDER_INSTANCES - 1),
    ).toBeNull();
    expect(validateAddInstanceDraft(baseDraft, MAX_PROVIDER_INSTANCES)).toBe(
      "provider.limitReachedError",
    );
  });

  test("validates required displayName, ACP commandPath, and OpenCode URL format", () => {
    expect(
      validateAddInstanceDraft(
        {
          providerKind: "claude",
          displayName: "   ",
          accentColor: "blue",
          commandPath: "",
          commandArgs: [],
          serverUrl: "",
          homePath: "",
        },
        5,
      ),
    ).toBe("provider.displayNameRequired");

    expect(
      validateAddInstanceDraft(
        {
          providerKind: "acp",
          displayName: "Custom ACP",
          accentColor: "slate",
          commandPath: "  ",
          commandArgs: [],
          serverUrl: "",
          homePath: "",
        },
        5,
      ),
    ).toBe("provider.acpCommandRequired");

    expect(
      validateAddInstanceDraft(
        {
          providerKind: "opencode",
          displayName: "Bad URL",
          accentColor: "violet",
          commandPath: "",
          commandArgs: [],
          serverUrl: "ftp://invalid.example",
          homePath: "",
        },
        5,
      ),
    ).toBe("provider.invalidServerUrl");
  });

  test("reconcileInstanceFormDraft syncs clean enabled toggles, preserves dirty edits with external enabled, and resets on instance switch", () => {
    const baseInstance: ProviderInstanceConfig = {
      id: "claude-work",
      providerKind: "claude",
      displayName: "Claude Work",
      accentColor: "amber",
      enabled: true,
      builtinDefault: false,
      environment: [],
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
    const toggledOffInstance: ProviderInstanceConfig = {
      ...baseInstance,
      enabled: false,
    };
    const otherInstance: ProviderInstanceConfig = {
      ...baseInstance,
      id: "codex-work",
      providerKind: "codex",
      displayName: "Codex Work",
      config: {
        providerKind: "codex",
        binaryPath: null,
        homePath: null,
        shadowHomePath: null,
        customModels: [],
      },
    };

    // Clean form + same-instance enabled toggle updates draft.enabled without spurious dirty state.
    const cleanDraft = createInstanceFormDraft(baseInstance);
    const reconciledClean = reconcileInstanceFormDraft({
      previousInstance: baseInstance,
      nextInstance: toggledOffInstance,
      currentDraft: cleanDraft,
    });
    expect(reconciledClean.enabled).toBe(false);
    expect(isInstanceDraftDirty(toggledOffInstance, reconciledClean)).toBe(
      false,
    );

    // Dirty form + same-instance enabled toggle preserves unsaved displayName while syncing enabled.
    const dirtyDraft = { ...cleanDraft, displayName: "Edited Claude Name" };
    const reconciledDirty = reconcileInstanceFormDraft({
      previousInstance: baseInstance,
      nextInstance: toggledOffInstance,
      currentDraft: dirtyDraft,
    });
    expect(reconciledDirty.displayName).toBe("Edited Claude Name");
    expect(reconciledDirty.enabled).toBe(false);
    expect(
      compileUpdateInstanceInput(toggledOffInstance, reconciledDirty).enabled,
    ).toBe(false);

    // Dirty form + external customModels update preserves unsaved edits while syncing customModels.
    const modelAddedInstance: ProviderInstanceConfig = {
      ...baseInstance,
      config: {
        ...baseInstance.config,
        customModels: [
          {
            id: "claude-opus-custom",
            displayName: "Opus Custom",
            supportsVision: true,
            effortLevels: ["low", "high"],
            defaultEffort: "high",
            pricing: { mode: "catalog" },
          },
        ],
      },
    };
    const reconciledModels = reconcileInstanceFormDraft({
      previousInstance: baseInstance,
      nextInstance: modelAddedInstance,
      currentDraft: dirtyDraft,
    });
    expect(reconciledModels.displayName).toBe("Edited Claude Name");
    expect(reconciledModels.customModels).toEqual([
      {
        id: "claude-opus-custom",
        displayName: "Opus Custom",
        supportsVision: true,
        effortLevels: ["low", "high"],
        defaultEffort: "high",
        pricing: { mode: "catalog" },
      },
    ]);

    // Dirty form + external environment update (e.g., ACP env_var secret save) preserves unsaved edits while merging new secret.
    const acpEnvBase: ProviderInstanceConfig = {
      ...baseInstance,
      environment: [
        {
          name: "KEEP_FLAG",
          sensitive: false,
          value: "1",
          secretRef: null,
        },
        {
          name: "REMOVE_ME",
          sensitive: false,
          value: "old",
          secretRef: null,
        },
      ],
    };
    const acpEnvUpdated: ProviderInstanceConfig = {
      ...acpEnvBase,
      environment: [
        {
          name: "KEEP_FLAG",
          sensitive: false,
          value: "1",
          secretRef: null,
        },
        {
          name: "ACP_API_KEY",
          sensitive: true,
          value: null,
          secretRef: "sec_acp_key_1",
        },
      ],
    };
    const dirtyEnvDraft = {
      ...createInstanceFormDraft(acpEnvBase),
      displayName: "Edited ACP Name",
    };
    const reconciledEnv = reconcileInstanceFormDraft({
      previousInstance: acpEnvBase,
      nextInstance: acpEnvUpdated,
      currentDraft: dirtyEnvDraft,
    });
    expect(reconciledEnv.displayName).toBe("Edited ACP Name");
    expect(reconciledEnv.environment.map((row) => row.name)).toEqual([
      "KEEP_FLAG",
      "ACP_API_KEY",
    ]);
    expect(reconciledEnv.environment[1]?.hasStoredSecret).toBe(true);
    expect(reconciledEnv.environment[1]?.secretMode).toBe("keep");

    // Switching to another instance resets the draft even when dirty.
    const switchedDraft = reconcileInstanceFormDraft({
      previousInstance: baseInstance,
      nextInstance: otherInstance,
      currentDraft: dirtyDraft,
    });
    expect(switchedDraft).toEqual(createInstanceFormDraft(otherInstance));
  });
});

describe("Provider instance fixed-point billing multiplier validation and compilation", () => {
  test("parses and formats 0.01..=100.0 multipliers cleanly to/from 100..=1_000_000 bps", () => {
    expect(parseCostMultiplierInput("")).toEqual({ ok: true, value: null });
    expect(parseCostMultiplierInput("   ")).toEqual({ ok: true, value: null });
    expect(parseCostMultiplierInput("0.01")).toEqual({ ok: true, value: 100 });
    expect(parseCostMultiplierInput("0.2")).toEqual({ ok: true, value: 2_000 });
    expect(parseCostMultiplierInput("1")).toEqual({ ok: true, value: 10_000 });
    expect(parseCostMultiplierInput("1.5")).toEqual({
      ok: true,
      value: 15_000,
    });
    expect(parseCostMultiplierInput("100")).toEqual({
      ok: true,
      value: 1_000_000,
    });
    expect(parseCostMultiplierInput("100.0")).toEqual({
      ok: true,
      value: 1_000_000,
    });

    // Strict out-of-range and syntax rejection before rounding.
    for (const invalid of [
      "0",
      "0.00999",
      "100.00001",
      "100.1",
      "-0.5",
      "abc",
      "1e2",
    ]) {
      expect(parseCostMultiplierInput(invalid)).toEqual({ ok: false });
    }

    expect(formatCostMultiplierBpsInput(null)).toBe("");
    expect(formatCostMultiplierBpsInput(100)).toBe("0.01");
    expect(formatCostMultiplierBpsInput(2_000)).toBe("0.2");
    expect(formatCostMultiplierBpsInput(10_000)).toBe("1");
    expect(formatCostMultiplierBpsInput(12_500)).toBe("1.25");
    expect(formatCostMultiplierBpsInput(1_000_000)).toBe("100");
  });

  test("tracks dirty state, validates bounds, and compiles UpdateProviderInstanceInput.costMultiplierBps", () => {
    const relayInstance: ProviderInstanceConfig = {
      id: "claude-relay",
      providerKind: "claude",
      displayName: "Claude Relay",
      accentColor: "orange",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: {
        providerKind: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      },
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: 2_000,
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    };

    const draft = createInstanceFormDraft(relayInstance);
    expect(draft.costMultiplier).toBe("0.2");
    expect(isInstanceDraftDirty(relayInstance, draft)).toBe(false);
    expect(validateEditInstanceDraft("claude", draft)).toBeNull();

    // Clearing back to blank marks dirty and compiles `costMultiplierBps: null` (1.0x).
    const clearedDraft = { ...draft, costMultiplier: "" };
    expect(isInstanceDraftDirty(relayInstance, clearedDraft)).toBe(true);
    expect(validateEditInstanceDraft("claude", clearedDraft)).toBeNull();
    expect(
      compileUpdateInstanceInput(relayInstance, clearedDraft).costMultiplierBps,
    ).toBeNull();

    // Changing to 0.5x compiles `costMultiplierBps: 5000`.
    const halfDraft = { ...draft, costMultiplier: "0.5" };
    expect(isInstanceDraftDirty(relayInstance, halfDraft)).toBe(true);
    expect(
      compileUpdateInstanceInput(relayInstance, halfDraft).costMultiplierBps,
    ).toBe(5_000);

    // Out-of-range value marks dirty, reports `provider.invalidCostMultiplier`, and throws instead of silently reverting.
    const badDraft = { ...draft, costMultiplier: "0.005" };
    expect(isInstanceDraftDirty(relayInstance, badDraft)).toBe(true);
    expect(validateEditInstanceDraft("claude", badDraft)).toBe(
      "provider.invalidCostMultiplier",
    );
    expect(() => compileUpdateInstanceInput(relayInstance, badDraft)).toThrow();
  });

  test("persistDraftBeforeAction validates draft and surfaces error toast instead of saving invalid costMultiplier", async () => {
    const relayInstance: ProviderInstanceConfig = {
      id: "claude-relay",
      providerKind: "claude",
      displayName: "Claude Relay",
      accentColor: "orange",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: {
        providerKind: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      },
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: 2_000,
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    };

    const invalidDraft = {
      ...createInstanceFormDraft(relayInstance),
      costMultiplier: "not-a-number",
    };
    let updateCalls = 0;
    const toasts = createToastCapture();
    try {
      const ok = await persistDraftBeforeAction({
        existing: relayInstance,
        draft: invalidDraft,
        onUpdate: async () => {
          updateCalls += 1;
          return relayInstance;
        },
      });
      expect(ok).toBe(false);
      expect(updateCalls).toBe(0);
      expect(toasts.latestError()).toBeTruthy();
    } finally {
      toasts.dispose();
    }
  });
});
