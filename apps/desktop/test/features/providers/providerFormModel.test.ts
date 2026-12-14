/**
 * Unit tests for Provider Instance form state, strict secret non-echo handling,
 * keep/set/clear SecretFieldPatch compilation, literal ACP commandArgs preservation,
 * and 64-instance ceiling validation.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderInstanceConfig } from "@pamu/contracts";
import { shouldSyncInstanceFormDraft } from "@/features/providers/config";
import {
  compileCreateInstanceInput,
  compileEnvVarPatches,
  compileSecretFieldPatch,
  compileUpdateInstanceInput,
  createInstanceFormDraft,
  validateAddInstanceDraft,
} from "@/features/providers/config/providerFormModel";
import { MAX_PROVIDER_INSTANCES } from "@/features/providers/providerDrivers";

describe("SecretFieldPatch zero-plaintext-echo invariant", () => {
  test("never echoes stored secret refs into form values and compiles keep/set/clear cleanly", () => {
    const opencodeInstance: ProviderInstanceConfig = {
      id: "opencode-remote",
      driver: "opencode",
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
        driver: "opencode",
        binaryPath: null,
        serverUrl: "https://opencode.internal:4096",
        serverPasswordSecretRef: "sec_opencode_server_pw",
        customModels: ["gpt-5"],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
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
      driver: "acp",
      displayName: "My ACP Agent",
      accentColor: "cyan",
      commandPath: '  "/opt/agents/my-acp"  ',
      commandArgs: ["--mode", "acp --with spaces", "--config=/path/with space"],
      serverUrl: "",
      homePath: "",
    });
    expect(payload.config.driver).toBe("acp");
    if (payload.config.driver === "acp") {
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
      driver: "claude" as const,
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
          driver: "claude",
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
          driver: "acp",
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
          driver: "opencode",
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

  test("shouldSyncInstanceFormDraft preserves unsaved edits across same-instance enabled/default toggles", () => {
    expect(
      shouldSyncInstanceFormDraft({
        previousInstanceId: "claude-work",
        nextInstanceId: "claude-work",
        isDirty: true,
      }),
    ).toBe(false);
    expect(
      shouldSyncInstanceFormDraft({
        previousInstanceId: "claude-work",
        nextInstanceId: "claude-work",
        isDirty: false,
      }),
    ).toBe(true);
    expect(
      shouldSyncInstanceFormDraft({
        previousInstanceId: "claude-work",
        nextInstanceId: "codex-work",
        isDirty: true,
      }),
    ).toBe(true);
  });
});
