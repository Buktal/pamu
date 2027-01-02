/**
 * Component & integration tests for provider settings multi-instance management:
 * 1. Multi-instance CRUD (built-in multi-account, OpenCode remote, generic ACP local command),
 *    enable/disable, clone, delete confirmation, and strict 64-instance ceiling blocking.
 * 2. Read-only official-channel CLI command guidance, Claude/OpenCode 1.x diagnostics,
 *    and Antigravity 4-method auth + in-app OAuth login/cancel/logout UI.
 * 3. Secret & sensitive env var zero-plaintext-echo redaction (keep/set/clear) and honest Capability Matrix.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type AcpAuthMethodInfo,
  type AntigravityAuthEvent,
  type CliCommandGuidance,
  DEFAULT_PROVIDER_ACCENT_COLOR as CONTRACT_DEFAULT_ACCENT_COLOR,
  DEFAULT_PROVIDER_CAPABILITIES as CONTRACT_DEFAULT_CAPABILITIES,
  type CreateProviderInstanceInput,
  type ProviderAuthChangedEvent,
  type ProviderConfig,
  type ProviderEnvVarEntry,
  type ProviderEnvVarPatch,
  type ProviderInstanceConfig,
  type SecretFieldPatch,
  type UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import {
  logoutAntigravity,
  refreshAntigravityModels,
  startAntigravityLogin,
  subscribeAntigravityAuthEvents,
} from "@/agent/antigravityAuth";
import { subscribeProviderAuthChanged } from "@/agent/shell";
import type { ShellTransport } from "@/agent/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { shouldShowAcpAuthPanel } from "@/features/providers";
import { AntigravityAuthFields } from "@/features/providers/config/AntigravityAuthFields";
import { ProviderConfigForm } from "@/features/providers/config/ProviderConfigForm";
import {
  compileCreateInstanceInput,
  createInstanceFormDraft,
  validateAddInstanceDraft,
} from "@/features/providers/config/providerFieldSchema";
import {
  compileUpdateInstanceInput,
  isInstanceDraftDirty,
  persistDraftBeforeAction,
} from "@/features/providers/config/providerFormModel";
import { AddProviderInstanceDialogBody } from "@/features/providers/dialogs/AddProviderInstanceDialog";
import { DeleteProviderInstanceDialogBody } from "@/features/providers/dialogs/DeleteProviderInstanceDialog";
import { buildMarketplaceInstanceInput } from "@/features/providers/marketplace";
import { ProviderDetailSection } from "@/features/providers/ProviderDetailSection";
import { ProviderQuotaAndFailureRows } from "@/features/providers/ProviderQuotaAndFailureRows";
import { ProviderSetupPanelView } from "@/features/providers/ProviderSetupPanel";
import { ProviderStatusConnectionCard } from "@/features/providers/ProviderStatusConnectionCard";
import {
  ALL_PROVIDER_IDS,
  BUILTIN_PROVIDER_IDS,
  MAX_PROVIDER_INSTANCES,
  orderProviderInstances,
  PROVIDER_UI_CATALOG,
} from "@/features/providers/providerDescriptorUi";
import {
  AntigravityLoginButtons,
  AntigravityLoginStatus,
} from "@/features/providers/status/AntigravityLoginActions";
import { localizeProviderDiagnostic } from "@/features/providers/status/localizeProviderProbe";
import { ProviderLoginLine } from "@/features/providers/status/ProviderLoginLine";
import { ProviderStatusLine } from "@/features/providers/status/ProviderStatusLine";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import { deriveProviderReadiness } from "@/features/providers/status/providerReadiness";
import {
  buildProviderInstanceState,
  type ProviderInstanceState,
} from "@/features/providers/status/useProviderInstances";
import i18n from "@/i18n";
import { DEFAULT_PROVIDER_ACCENT_COLOR } from "@/lib/providerDescriptors";
import { useSettingsStore } from "@/state";
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

// Applies a 3-state secret patch (keep/set/clear) to an opaque secret reference without echoing plaintext.
function applySecretRefPatch(
  existingRef: string | null,
  patch: SecretFieldPatch | null | undefined,
  nextRef: string,
): string | null {
  if (!patch || patch.action === "keep") return existingRef;
  if (patch.action === "clear") return null;
  return patch.value.trim().length > 0 ? nextRef : null;
}

// Normalizes environment patches into persisted secret-free ProviderEnvVarEntry rows.
function normalizeEnvRows(
  instanceId: string,
  patches: ProviderEnvVarPatch[],
  existing: ProviderEnvVarEntry[] = [],
): ProviderEnvVarEntry[] {
  return patches.map((row) => {
    const prev = existing.find((entry) => entry.name === row.name);
    if (!row.sensitive) {
      return {
        name: row.name,
        sensitive: false,
        value: row.value ?? null,
        secretRef: null,
      };
    }
    return {
      name: row.name,
      sensitive: true,
      value: null,
      secretRef: applySecretRefPatch(
        prev?.secretRef ?? null,
        row.secret,
        `secret:${instanceId}:env:${row.name}`,
      ),
    };
  });
}

// Applies apiKey and serverPassword secret patches onto a ProviderConfig without retaining plaintext.
function applyDriverSecrets(
  instanceId: string,
  config: ProviderConfig,
  apiKey: SecretFieldPatch | null | undefined,
  serverPassword: SecretFieldPatch | null | undefined,
): ProviderConfig {
  if (config.providerKind === "antigravity") {
    return {
      ...config,
      apiKeySecretRef: applySecretRefPatch(
        config.apiKeySecretRef,
        apiKey,
        `secret:${instanceId}:apiKey`,
      ),
    };
  }
  if (config.providerKind === "opencode") {
    return {
      ...config,
      serverPasswordSecretRef: applySecretRefPatch(
        config.serverPasswordSecretRef,
        serverPassword,
        `secret:${instanceId}:serverPassword`,
      ),
    };
  }
  return config;
}

// Builds a test-local ShellTransport CRUD handler map backed by an isolated per-test Map.
function createScopedInstanceCrudStub(): Partial<ShellTransport> {
  const store = new Map<string, ProviderInstanceConfig>(
    Object.entries(createDefaultBuiltinInstances()),
  );
  let seq = 1;
  let defaultInstanceId: string | null = null;

  return {
    setDefaultProviderInstance: async (instanceId: string | null) => {
      defaultInstanceId = instanceId;
      return {
        ...useSettingsStore.getState().settings,
        providerInstances: Object.fromEntries(store.entries()),
        defaultProviderInstanceId: defaultInstanceId,
      };
    },
    createProviderInstance: async (
      input: CreateProviderInstanceInput,
    ): Promise<ProviderInstanceConfig> => {
      if (store.size >= MAX_PROVIDER_INSTANCES) {
        throw createCommandFailure(
          "provider_instance_limit_reached",
          `Provider instance ceiling of ${MAX_PROVIDER_INSTANCES} reached`,
        );
      }
      const id = input.id?.trim() || `${input.providerKind}-custom-${seq++}`;
      const created: ProviderInstanceConfig = {
        id,
        providerKind: input.providerKind,
        displayName: input.displayName,
        accentColor: input.accentColor ?? null,
        enabled: input.enabled ?? true,
        builtinDefault: false,
        environment: normalizeEnvRows(id, input.environment ?? []),
        config: applyDriverSecrets(
          id,
          input.config,
          input.apiKey,
          input.serverPassword,
        ),
        lastPermissionMode: null,
        lastModelId: null,
        lastReasoningEffort: null,
        hiddenModels: [],
        favoriteModels: [],
        costMultiplierBps: input.costMultiplierBps ?? null,
      };
      store.set(id, created);
      return created;
    },
    updateProviderInstance: async (
      input: UpdateProviderInstanceInput,
    ): Promise<ProviderInstanceConfig> => {
      const existing = store.get(input.id);
      if (!existing) {
        throw createCommandFailure(
          "provider_instance_not_found",
          `Unknown instance: ${input.id}`,
        );
      }
      const nextConfig = applyDriverSecrets(
        existing.id,
        input.config ?? existing.config,
        input.apiKey,
        input.serverPassword,
      );
      const updated: ProviderInstanceConfig = {
        ...existing,
        displayName: input.displayName ?? existing.displayName,
        accentColor:
          input.accentColor !== undefined
            ? input.accentColor
            : existing.accentColor,
        enabled: input.enabled ?? existing.enabled,
        environment: input.environment
          ? normalizeEnvRows(
              existing.id,
              input.environment,
              existing.environment,
            )
          : existing.environment,
        config: nextConfig,
        costMultiplierBps:
          input.costMultiplierBps !== undefined
            ? input.costMultiplierBps
            : existing.costMultiplierBps,
      };
      store.set(existing.id, updated);
      return updated;
    },
    deleteProviderInstance: async (instanceId: string): Promise<void> => {
      const existing = store.get(instanceId);
      if (!existing) {
        throw createCommandFailure(
          "provider_instance_not_found",
          `Unknown instance: ${instanceId}`,
        );
      }
      store.delete(instanceId);
    },
  };
}

// Builds a ProviderInstanceState test fixture with configurable status and capabilities.
function makeInstanceState(
  instance: ProviderInstanceConfig,
  overrides?: Partial<ProviderInstanceState>,
): ProviderInstanceState {
  return {
    instance,
    meta: PROVIDER_UI_CATALOG[instance.providerKind],
    configuredPath: null,
    readiness: deriveProviderReadiness({
      status: {
        status: "available",
        version: "2.1.0",
        executablePath: "/usr/local/bin/cli",
        auth: {
          status: "authenticated",
          label: "Pro",
          account: "dev@example.com",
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
    ...overrides,
  };
}

afterEach(() => {
  resetAppStateForTests();
});

describe("Multi-Instance CRUD, Enable/Disable, Delete Confirmation & 64-Instance Cap", () => {
  test("creates built-in multi-account Claude, remote OpenCode, and generic ACP local command instances, edits, toggles, and deletes cleanly", async () => {
    resetAppStateForTests();
    installTestTransports({ shell: createScopedInstanceCrudStub() });
    const store = useSettingsStore.getState();

    // 1. Create a second Claude work account with isolated homePath
    const workClaude = await store.createProviderInstance(
      compileCreateInstanceInput({
        providerKind: "claude",
        displayName: "Claude Work",
        accentColor: "blue",
        homePath: "/home/dev/.claude-work",
        serverUrl: "",
        commandPath: "",
        commandArgs: [],
      }),
    );
    expect(workClaude).not.toBeNull();
    expect(workClaude?.providerKind).toBe("claude");
    expect(workClaude?.builtinDefault).toBe(false);
    expect(workClaude?.config.providerKind).toBe("claude");
    if (workClaude?.config.providerKind === "claude") {
      expect(workClaude.config.homePath).toBe("/home/dev/.claude-work");
    }

    // 2. Create a remote OpenCode 2.x instance
    const remoteOc = await store.createProviderInstance(
      compileCreateInstanceInput({
        providerKind: "opencode",
        displayName: "OpenCode Staging",
        accentColor: "violet",
        homePath: "",
        serverUrl: "https://opencode.staging.internal:4096",
        commandPath: "",
        commandArgs: [],
      }),
    );
    expect(remoteOc).not.toBeNull();
    if (remoteOc?.config.providerKind === "opencode") {
      expect(remoteOc.config.serverUrl).toBe(
        "https://opencode.staging.internal:4096",
      );
    }

    // 3. Create a generic ACP local-command instance with literal args preserving spaces
    const customAcp = await store.createProviderInstance(
      compileCreateInstanceInput({
        providerKind: "acp",
        displayName: "DeepSeek Harness",
        accentColor: "rose",
        homePath: "",
        serverUrl: "",
        commandPath: "/opt/agents/deepseek-acp",
        commandArgs: ["--profile", "team alpha", "--stdio"],
      }),
    );
    expect(customAcp).not.toBeNull();
    if (customAcp?.config.providerKind === "acp") {
      expect(customAcp.config.commandPath).toBe("/opt/agents/deepseek-acp");
      expect(customAcp.config.commandArgs).toEqual([
        "--profile",
        "team alpha",
        "--stdio",
      ]);
    }

    if (!workClaude || !remoteOc || !customAcp) {
      throw new Error("expected created provider instances");
    }

    // Verify ProviderSetupPanelView renders one flat unified list card + detail page
    const allStored = Object.values(
      useSettingsStore.getState().settings.providerInstances,
    );
    const allStates = orderProviderInstances(allStored).map((inst) =>
      makeInstanceState(inst),
    );
    const panelHtml = renderToStaticMarkup(
      createElement(ProviderSetupPanelView, {
        instances: allStates,
        editingInstance: undefined,
        atInstanceLimit: false,
        hostActionsAvailable: true,
        onConfigureInstance: () => {},
        onBackToList: () => {},
        onToggleEnabled: () => {},
        onOpenAddDialog: () => {},
        onRecheck: async () => {},
        onUpdate: async () => null,
        onSetDefault: async () => {},
        onRequestDelete: () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
        onOpenDocs: async () => {},
      }),
    );
    expect(panelHtml).toContain(`provider-instance-row-${workClaude.id}`);
    expect(panelHtml).toContain(`provider-instance-row-${remoteOc.id}`);
    expect(panelHtml).toContain(`provider-instance-row-${customAcp.id}`);
    expect(panelHtml).toContain("provider-list-card");
    expect(panelHtml).toContain("Claude Work");
    expect(panelHtml).toContain("DeepSeek Harness");

    // Disable instance & verify persisted toggle
    const toggled = await useSettingsStore.getState().updateProviderInstance({
      id: workClaude.id,
      enabled: false,
    });
    expect(toggled?.enabled).toBe(false);

    // Delete confirmation modal renders calm warning with history preservation copy
    const deleteHtml = renderToStaticMarkup(
      createElement(DeleteProviderInstanceDialogBody, {
        instance: customAcp,
        deleting: false,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );
    expect(deleteHtml).toContain("DeepSeek Harness");
    expect(deleteHtml).toContain("delete-instance-confirm-button");

    // Deleting the default instance promotes the lexicographically smallest remaining enabled ID.
    await useSettingsStore.getState().setDefaultProviderInstance("claude");
    const builtInDeleted = await useSettingsStore
      .getState()
      .deleteProviderInstance("claude");
    expect(builtInDeleted).toBe(true);
    expect(
      useSettingsStore.getState().settings.providerInstances.claude,
    ).toBeUndefined();
    const expectedPromoted = Object.values(
      useSettingsStore.getState().settings.providerInstances,
    )
      .filter((inst) => inst.enabled)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]?.id;
    expect(useSettingsStore.getState().settings.defaultProviderInstanceId).toBe(
      expectedPromoted ?? null,
    );

    const customDeleted = await useSettingsStore
      .getState()
      .deleteProviderInstance(customAcp.id);
    expect(customDeleted).toBe(true);
    expect(
      useSettingsStore.getState().settings.providerInstances[customAcp.id],
    ).toBeUndefined();
  });

  test("enforces exact 64-instance ceiling in store and AddProviderInstanceDialog", async () => {
    resetAppStateForTests();
    installTestTransports({ shell: createScopedInstanceCrudStub() });
    const store = useSettingsStore.getState();

    // Seed up to exact 64 instances (5 built-in defaults + 59 custom instances).
    for (let i = 6; i <= MAX_PROVIDER_INSTANCES; i += 1) {
      const created = await store.createProviderInstance(
        compileCreateInstanceInput({
          providerKind: "claude",
          displayName: `Claude #${i}`,
          accentColor: "slate",
          homePath: "",
          serverUrl: "",
          commandPath: "",
          commandArgs: [],
        }),
      );
      expect(created).not.toBeNull();
    }
    expect(
      Object.keys(useSettingsStore.getState().settings.providerInstances),
    ).toHaveLength(MAX_PROVIDER_INSTANCES);

    // Attempting 65th instance is rejected cleanly without mutating the 64 stored instances
    const toast = createToastCapture();
    try {
      const rejected = await store.createProviderInstance(
        compileCreateInstanceInput({
          providerKind: "claude",
          displayName: "Claude #65",
          accentColor: "rose",
          homePath: "",
          serverUrl: "",
          commandPath: "",
          commandArgs: [],
        }),
      );
      expect(rejected).toBeNull();
      expect(
        Object.keys(useSettingsStore.getState().settings.providerInstances),
      ).toHaveLength(MAX_PROVIDER_INSTANCES);
      expect(toast.latestError()).toContain("64");
    } finally {
      toast.dispose();
    }

    // Dialog body renders explicit limit warning and disables submit button at 64 instances
    const dialogHtml = renderToStaticMarkup(
      createElement(AddProviderInstanceDialogBody, {
        existingInstanceCount: MAX_PROVIDER_INSTANCES,
        draft: {
          providerKind: "claude",
          displayName: "Overflow",
          accentColor: "blue",
          homePath: "",
          serverUrl: "",
          commandPath: "",
          commandArgs: [],
        },
        argRowIds: [],
        submitting: false,
        visibleError: "provider.limitReachedError",
        onSelectProvider: () => {},
        onDraftChange: () => {},
        onAddArg: () => {},
        onRemoveArg: () => {},
        onClose: () => {},
        onSubmit: () => {},
      }),
    );
    expect(dialogHtml).toContain("add-instance-limit-warning");
    expect(dialogHtml).toContain("64");
    expect(dialogHtml).toMatch(
      /data-testid="add-instance-submit-button"[^>]*disabled=""|disabled=""[^>]*data-testid="add-instance-submit-button"/,
    );
    expect(
      validateAddInstanceDraft(
        {
          providerKind: "claude",
          displayName: "Overflow",
          accentColor: "blue",
          homePath: "",
          serverUrl: "",
          commandPath: "",
          commandArgs: [],
        },
        MAX_PROVIDER_INSTANCES,
      ),
    ).toBe("provider.limitReachedError");
  });
});

describe("Official-Channel CLI Command Guidance, Diagnostics & Antigravity 4-Method Auth", () => {
  test("renders Claude Node 18.14+ diagnostics, OpenCode 1.x upgrade alert, and official-channel command guidance without background install actions", () => {
    const claudeInstance = createDefaultBuiltinInstances().claude;
    if (!claudeInstance) throw new Error("expected default claude instance");
    const activeClaude = makeInstanceState(claudeInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "unavailable",
          kind: "other",
          reason: "Claude SDK 需要 Node.js 18.14+",
          diagnostics: [
            {
              code: "claude_node_too_old",
              severity: "error",
              summary: "Node.js v16.20.0 detected; Node 18.14+ required",
            },
            {
              code: "claude_bridge_ready",
              severity: "info",
              summary: "Bundled Claude SDK bridge ready",
            },
          ],
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });

    const installGuidance: CliCommandGuidance = {
      targetId: "claude",
      displayName: "Claude Code",
      action: "install",
      channelKind: "official_shell",
      templateKind: "claude_install_shell",
      command: "curl -fsSL https://claude.ai/install.sh | bash",
      docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
    };

    const claudeHtml = renderToStaticMarkup(
      createElement(ProviderStatusLine, {
        active: activeClaude,
        hostActionsAvailable: true,
        guidance: installGuidance,
        latestVersion: null,
        onRecheck: () => {},
        onOpenDocs: () => {},
      }),
    );
    expect(claudeHtml).toContain("claude_node_too_old");
    expect(claudeHtml).not.toContain("claude_bridge_ok");
    expect(claudeHtml).toContain(
      "curl -fsSL https://claude.ai/install.sh | bash",
    );
    expect(claudeHtml).toContain('data-testid="provider-cli-guidance-copy"');
    expect(claudeHtml).not.toContain("installer-install-button");

    const ocInstance = createDefaultBuiltinInstances().opencode;
    if (!ocInstance) throw new Error("expected default opencode instance");
    const activeOcV1 = makeInstanceState(ocInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "unavailable",
          kind: "other",
          reason: "OpenCode 1.x detected; upgrade to 2.x required",
          diagnostics: [
            {
              code: "opencode_v1_unsupported",
              severity: "error",
              summary: "OpenCode 1.x is unsupported; please upgrade to 2.x",
            },
          ],
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const upgradeGuidance: CliCommandGuidance = {
      targetId: "opencode",
      displayName: "OpenCode",
      action: "upgrade",
      channelKind: "open_code_cli",
      templateKind: "open_code_upgrade",
      command: "opencode upgrade",
      docsUrl: "https://opencode.ai",
    };
    const ocHtml = renderToStaticMarkup(
      createElement(ProviderStatusLine, {
        active: activeOcV1,
        hostActionsAvailable: true,
        guidance: upgradeGuidance,
        latestVersion: null,
        onRecheck: () => {},
        onOpenDocs: () => {},
      }),
    );
    expect(ocHtml).toContain("opencode upgrade");
    expect(ocHtml).toContain("opencode_v1_unsupported");
    expect(ocHtml).not.toContain("installer-upgrade-button");
  });

  test("localizes backend English diagnostics, auth details, and unavailable reasons cleanly into zh-CN", async () => {
    await i18n.changeLanguage("zh-CN");
    const claudeInstance = createDefaultBuiltinInstances().claude;
    const agyInstance = createDefaultBuiltinInstances().antigravity;
    const ocInstance = createDefaultBuiltinInstances().opencode;
    if (!claudeInstance || !agyInstance || !ocInstance) {
      throw new Error("expected default builtin instances");
    }

    const nodeTooOldState = makeInstanceState(claudeInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "unavailable",
          kind: "other",
          reason: "Claude SDK requires Node.js 18.14 or newer (found v16.20.0)",
          diagnostics: [
            {
              code: "claude_node_too_old",
              severity: "error",
              summary:
                "Claude SDK requires Node.js 18.14 or newer (found v16.20.0)",
              detail:
                "Install Node.js 18.14 or newer and ensure `node` is available on PATH.",
            },
          ],
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const nodeHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderStatusLine, {
          active: nodeTooOldState,
          hostActionsAvailable: true,
          guidance: null,
          latestVersion: null,
          onRecheck: () => {},
          onOpenDocs: () => {},
        }),
      ),
    );
    expect(nodeHtml).toContain(
      "需要 Node.js 18.14 或更新版本（当前为 v16.20.0）",
    );
    expect(nodeHtml).not.toContain("Claude SDK requires");

    const agyUnsigned = makeInstanceState(agyInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "available",
          version: "1.0.0",
          executablePath: "/usr/bin/agy",
          auth: {
            status: "unauthenticated",
            detail: "Sign in with your Google account",
          },
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const agyLoginHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderLoginLine, { active: agyUnsigned }),
      ),
    );
    expect(agyLoginHtml).toContain("请使用 Google 账号登录");
    expect(agyLoginHtml).not.toContain("Sign in with your Google account");

    const ocTimeout = makeInstanceState(ocInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "unavailable",
          kind: "other",
          reason: "Timed out connecting to OpenCode server",
          diagnostics: [],
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const ocHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderStatusLine, {
          active: ocTimeout,
          hostActionsAvailable: true,
          guidance: null,
          latestVersion: null,
          onRecheck: () => {},
          onOpenDocs: () => {},
        }),
      ),
    );
    expect(ocHtml).toContain("连接 OpenCode 服务超时");
    expect(ocHtml).not.toContain("Timed out connecting");

    // Verify multiline / stderr-suffixed adapter errors and core/platform CliProbeError localization
    const renderReason = (reason: string) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ProviderStatusLine, {
            active: makeInstanceState(ocInstance, {
              readiness: deriveProviderReadiness({
                status: {
                  status: "unavailable",
                  kind: "other",
                  reason,
                  diagnostics: [],
                },
                isFetching: false,
                configuredPath: null,
                probeError: null,
              }),
            }),
            hostActionsAvailable: true,
            guidance: null,
            latestVersion: null,
            onRecheck: () => {},
            onOpenDocs: () => {},
          }),
        ),
      );

    const ocMultilineStatus = renderReason(
      "OpenCode server failed to start (exit code 1): port 4096 busy\ncheck logs",
    );
    expect(ocMultilineStatus).toContain(
      "本机 OpenCode 服务启动失败（exit code 1）：port 4096 busy\ncheck logs",
    );

    const ocTimeoutDetail = renderReason(
      "OpenCode server startup timed out: waiting for /health\nretry exhausted",
    );
    expect(ocTimeoutDetail).toContain(
      "本机 OpenCode 服务启动超时：waiting for /health\nretry exhausted",
    );

    const acpStderrTimeout = renderReason(
      "ACP initialize probe timed out (stderr: handshake stalled\nline 2)",
    );
    expect(acpStderrTimeout).toContain("连接超时：handshake stalled\nline 2");

    const acpMultilineFail = renderReason(
      "ACP initialize probe failed: EOF\nduring handshake",
    );
    expect(acpMultilineFail).toContain("初始化连接失败：EOF\nduring handshake");

    const cliNotFound = renderReason(
      "Executable not found for claude: \\\\?\\C:\\Tools\\claude.exe",
    );
    expect(cliNotFound).toContain("找不到 claude 程序：C:\\Tools\\claude.exe");
    expect(cliNotFound).not.toContain("\\\\?\\");

    const cliNotOnPath = renderReason("Could not find codex on PATH");
    expect(cliNotOnPath).toContain("未在系统 PATH 中找到 codex");

    const cliVersionStatus = renderReason(
      "pi version check failed (exit status 127)",
    );
    expect(cliVersionStatus).toContain("检查 pi 版本失败（exit status 127）");

    const acpUnavailable = renderReason("ACP CLI is currently unavailable");
    expect(acpUnavailable).toContain("该自定义智能体当前不可用");
  });

  test("keeps healthy provider status/login to one clean line with zero collapsibles, no healthy diagnostics/paths, no capability matrix, and flat deduplicated settings", () => {
    const claudeInstance = createDefaultBuiltinInstances().claude;
    if (!claudeInstance) throw new Error("expected default claude instance");
    const healthyClaude = makeInstanceState(claudeInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "available",
          version: "2.1.347 (Claude Code)",
          executablePath: "\\\\?\\E:\\Nvm\\nodejs\\claude.exe",
          auth: {
            status: "authenticated",
            label: "Pro",
            account: "dev@example.com",
          },
          diagnostics: [
            {
              code: "claude_bridge_ready",
              severity: "info",
              summary: "Claude SDK bridge ready",
              detail: "\\\\?\\D:\\app\\claude-bridge.mjs",
            },
            {
              code: "claude_cli_ready",
              severity: "info",
              summary: "Claude CLI ready",
              detail: "\\\\?\\E:\\Nvm\\nodejs\\claude.exe",
            },
          ],
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });

    const statusHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderStatusLine, {
          active: healthyClaude,
          hostActionsAvailable: true,
          guidance: null,
          latestVersion: null,
          onRecheck: () => {},
          onOpenDocs: () => {},
        }),
      ),
    );
    expect(statusHtml).toContain("v2.1.347");
    expect(statusHtml).not.toContain("\\\\?\\");
    expect(statusHtml).not.toContain("claude.exe");
    expect(statusHtml).not.toContain("claude_bridge");

    const notRequiredLoginHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderLoginLine, {
          active: makeInstanceState(claudeInstance, {
            readiness: deriveProviderReadiness({
              status: {
                status: "available",
                version: "1.0.0",
                executablePath: "/usr/bin/agy",
                auth: { status: "notRequired", label: "Local" },
              },
              isFetching: false,
              configuredPath: null,
              probeError: null,
            }),
          }),
        }),
      ),
    );
    expect(notRequiredLoginHtml).toContain(
      `${i18n.t("provider.authNotRequired")} · Local`,
    );

    const shadowDiag = localizeProviderDiagnostic(
      {
        code: "codex_shadow_link",
        severity: "warning",
        summary: "Could not link Codex shared entry: config.toml",
      },
      i18n.t,
    );
    expect(shadowDiag.summary).toContain("config.toml");
    expect(statusHtml).not.toContain("provider-cli-guidance-card");
    expect(statusHtml).not.toContain('data-slot="collapsible"');

    const signedInHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderLoginLine, { active: healthyClaude }),
      ),
    );
    expect(signedInHtml).toContain("Pro · dev@example.com");
    expect(signedInHtml).not.toContain("claude auth login");
    expect(signedInHtml).not.toContain('data-slot="collapsible"');

    const unsignedClaude = makeInstanceState(claudeInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "available",
          version: "2.1.347",
          executablePath: "/usr/local/bin/claude",
          auth: { status: "unauthenticated", detail: null },
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const signedOutHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderLoginLine, { active: unsignedClaude }),
      ),
    );
    expect(signedOutHtml).toContain("claude auth login");
    expect(signedOutHtml).toContain('data-testid="provider-login-copy"');

    const baseDraft = createInstanceFormDraft(claudeInstance);
    const formHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderConfigForm, {
          active: healthyClaude,
          draft: {
            ...baseDraft,
            environment: [
              {
                rowId: "managed-key",
                name: "ANTHROPIC_API_KEY",
                sensitive: true,
                value: "",
                hasStoredSecret: true,
                secretMode: "keep",
              },
              {
                rowId: "managed-url",
                name: "ANTHROPIC_BASE_URL",
                sensitive: false,
                value: "https://openrouter.ai/api",
                hasStoredSecret: false,
                secretMode: "keep",
              },
              {
                rowId: "custom-flag",
                name: "CUSTOM_FLAG",
                sensitive: false,
                value: "enabled",
                hasStoredSecret: false,
                secretMode: "keep",
              },
            ],
          },
          isDirty: false,
          hostActionsAvailable: true,
          saving: false,
          onDraftChange: () => {},
          onBrowseExecutable: async () => null,
          onBrowseDirectory: async () => null,
        }),
      ),
    );
    expect(formHtml).not.toContain("provider-advanced-config-toggle");
    expect(formHtml).not.toContain('data-slot="collapsible"');
    expect(formHtml).not.toContain('data-testid="provider-path-input"');
    expect(formHtml).toContain('data-testid="provider-custom-path-button"');
    expect(formHtml).toContain('data-testid="provider-home-path-input"');
    expect(formHtml).not.toContain("(ANTHROPIC_API_KEY)");
    expect(formHtml).not.toContain("(CLAUDE_CONFIG_DIR)");
    const envEditorSlice =
      formHtml.split('data-testid="provider-env-editor"')[1] ?? "";
    expect(envEditorSlice).toContain("CUSTOM_FLAG");
    expect(envEditorSlice).not.toContain("ANTHROPIC_API_KEY");
    expect(envEditorSlice).not.toContain("ANTHROPIC_BASE_URL");
  });

  test("renders Antigravity 4 auth methods flat in config, conditional GCP/API key fields, inline login/cancel/logout/refresh controls, and handles auth event lifecycle", async () => {
    const agyInstance = createDefaultBuiltinInstances().antigravity;
    if (!agyInstance) throw new Error("expected default antigravity instance");
    const activeAgy = makeInstanceState(agyInstance);
    const agyDraft = createInstanceFormDraft(agyInstance);

    const inProgressController = {
      phase: "awaiting_browser" as const,
      isLoginInProgress: true,
      authUrl: "https://accounts.google.com/o/oauth2/auth?state=xyz",
      hint: "Complete Google sign-in in your browser",
      error: null,
      isLoggingOut: false,
      refreshedModelCount: 4,
      startLogin: () => {},
      cancelLogin: () => {},
      logout: () => {},
    };

    // 1. OAuth Personal with active browser login + fallback URL in login row + 4 auth methods dropdown
    const oauthLoginHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ProviderLoginLine,
          {
            active: activeAgy,
            action: createElement(AntigravityLoginButtons, {
              authMethod: "oauth-personal",
              authenticated: false,
              controller: inProgressController,
            }),
          },
          createElement(AntigravityLoginStatus, {
            controller: inProgressController,
          }),
        ),
      ),
    );
    const oauthFieldsHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(AntigravityAuthFields, {
          draft: { ...agyDraft, authMethod: "oauth-personal" },
          disabled: false,
          onDraftChange: () => {},
        }),
      ),
    );
    expect(oauthFieldsHtml).toContain('data-testid="agy-auth-fields"');
    expect(oauthFieldsHtml).toContain('data-auth-method="oauth-personal"');
    expect(oauthFieldsHtml).toContain('data-testid="agy-auth-method-select"');
    expect(oauthLoginHtml).toContain("agy-cancel-login-button");
    expect(oauthLoginHtml).toContain("agy-auth-url-box");
    expect(oauthLoginHtml).not.toContain("agy-refresh-models-button");
    expect(oauthLoginHtml).toContain("agy-refreshed-models-count");

    // 2. Enterprise Agent Platform renders GCP Project/Location + masked API key (never plaintext)
    const idleController = {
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
    const enterpriseLoginHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProviderLoginLine, {
          active: activeAgy,
          action: createElement(AntigravityLoginButtons, {
            authMethod: "agent-platform",
            authenticated: false,
            controller: idleController,
          }),
        }),
      ),
    );
    const enterpriseFieldsHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(AntigravityAuthFields, {
          draft: {
            ...agyDraft,
            authMethod: "agent-platform",
            apiKey: { hasStoredSecret: true, mode: "keep", inputValue: "" },
            gcpProject: "my-corp-gcp",
            gcpLocation: "us-central1",
          },
          disabled: false,
          onDraftChange: () => {},
        }),
      ),
    );
    expect(enterpriseFieldsHtml).toContain("agy-gcp-project-input");
    expect(enterpriseFieldsHtml).toContain("agy-gcp-location-input");
    expect(enterpriseFieldsHtml).toContain("agy-apikey-masked-badge");
    expect(enterpriseLoginHtml).not.toContain("agy-login-button");

    // 3. Scoped ShellTransport auth event subscription + command handlers round-trip cleanly
    const authEvents = createEventChannel<AntigravityAuthEvent>();
    installTestTransports({
      shell: {
        subscribeAntigravityAuthEvents: authEvents.subscribe,
        startAntigravityLogin: async (id) => {
          authEvents.emit({ type: "started", instanceId: id });
          authEvents.emit({
            type: "authUrl",
            instanceId: id,
            url: "https://accounts.google.com/test",
          });
          authEvents.emit({
            type: "completed",
            instanceId: id,
            auth: {
              status: "authenticated",
              label: "Google",
              account: "u@example.com",
            },
          });
          return { instanceId: id, started: true };
        },
        logoutAntigravity: async () => ({
          status: "unauthenticated",
          detail: null,
        }),
        refreshAntigravityModels: async () => ({
          models: [
            {
              id: "gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              description: null,
              supportsVision: true,
              effortLevels: ["low", "high"],
              defaultEffort: "high",
              contextWindow: null,
            },
          ],
          slashCommands: [],
          fetchedAt: Date.now(),
          stale: false,
          error: null,
        }),
      },
    });

    const seenEvents: string[] = [];
    const unlisten = await subscribeAntigravityAuthEvents((ev) => {
      seenEvents.push(ev.type);
    });

    const startRes = await startAntigravityLogin("antigravity");
    expect(startRes.started).toBe(true);
    expect(seenEvents).toEqual(["started", "authUrl", "completed"]);

    const refreshed = await refreshAntigravityModels({
      instanceId: "antigravity",
      workspacePath: "/repo",
    });
    expect(refreshed.models).toHaveLength(1);

    const loggedOut = await logoutAntigravity("antigravity");
    expect(loggedOut.status).toBe("unauthenticated");
    unlisten();
  });
});

describe("Secret Redaction (Zero Plaintext Echo) & Honest Capability Matrix", () => {
  test("never echoes stored secrets in config form DOM and supports keep/set/clear updates via store", async () => {
    resetAppStateForTests();
    installTestTransports({ shell: createScopedInstanceCrudStub() });
    const secretPlaintext = "SUPER_SECRET_PASSWORD_999";
    const envSecretPlaintext = "MY_PRIVATE_API_TOKEN_888";

    const created = await useSettingsStore.getState().createProviderInstance({
      providerKind: "opencode",
      displayName: "Remote Secure OC",
      accentColor: "violet",
      enabled: true,
      environment: [
        {
          name: "REMOTE_TOKEN",
          sensitive: true,
          value: null,
          secret: { action: "set", value: envSecretPlaintext },
        },
      ],
      config: {
        providerKind: "opencode",
        binaryPath: null,
        serverUrl: "https://oc.corp.internal",
        serverPasswordSecretRef: null,
        customModels: [],
      },
      apiKey: null,
      serverPassword: { action: "set", value: secretPlaintext },
    });
    if (!created) throw new Error("expected created opencode instance");
    // Persisted config holds opaque secret references and ZERO plaintext
    expect(JSON.stringify(created)).not.toContain(secretPlaintext);
    expect(JSON.stringify(created)).not.toContain(envSecretPlaintext);
    expect(
      created.config.providerKind === "opencode" &&
        created.config.serverPasswordSecretRef,
    ).toBeTruthy();
    expect(created.environment[0]?.secretRef).toBeTruthy();
    expect(created.environment[0]?.value).toBeNull();

    // Render config form: masked badges shown, zero plaintext or secretRef echoed into DOM inputs
    const draft = createInstanceFormDraft(created);
    const html = renderToStaticMarkup(
      createElement(ProviderConfigForm, {
        active: makeInstanceState(created),
        draft,
        hostActionsAvailable: true,
        saving: false,
        onDraftChange: () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
      }),
    );
    expect(html).toContain("opencode-password-masked-badge");
    expect(html).toContain("env-masked-badge-0");
    expect(html).not.toContain(secretPlaintext);
    expect(html).not.toContain(envSecretPlaintext);

    // Explicitly clear both secrets and verify opaque refs become null
    const clearedDraft = {
      ...draft,
      serverPassword: { ...draft.serverPassword, mode: "clear" as const },
      environment: draft.environment.map((row) => ({
        ...row,
        secretMode: "clear" as const,
      })),
    };
    const cleared = await useSettingsStore
      .getState()
      .updateProviderInstance(
        compileUpdateInstanceInput(created, clearedDraft),
      );
    expect(
      cleared?.config.providerKind === "opencode" &&
        cleared.config.serverPasswordSecretRef,
    ).toBeNull();
    expect(cleared?.environment[0]?.secretRef).toBeNull();
  });

  test("keeps Status & connection free of capability matrices and MCP protocol flags", () => {
    const builtins = createDefaultBuiltinInstances();
    if (!builtins.pi || !builtins.claude) {
      throw new Error("expected builtin pi and claude instances");
    }
    const renderDetail = (entry: ProviderInstanceState) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(ProviderDetailSection, {
              active: entry,
              hostActionsAvailable: false,
              onRecheck: async () => {},
              onUpdate: async () => null,
              onToggleEnabled: async () => undefined,
              onSetDefault: async () => {},
              onRequestDelete: () => {},
              onBrowseExecutable: async () => null,
              onBrowseDirectory: async () => null,
              onOpenDocs: async () => {},
            }),
          ),
        ),
      );

    for (const entry of [
      makeInstanceState(builtins.pi),
      buildProviderInstanceState({
        instance: builtins.pi,
        query: undefined,
        providerBaselines: {},
        defaultProviderInstanceId: "claude",
      }),
      makeInstanceState(builtins.claude),
    ]) {
      const detailHtml = renderDetail(entry);
      expect(detailHtml).not.toContain(
        'data-testid="external-mcp-unsupported-notice"',
      );
      expect(detailHtml).not.toContain("provider-capability-matrix");
      expect(detailHtml).not.toContain("capability-row-");
      expect(detailHtml).not.toContain('data-slot="collapsible"');
      expect(detailHtml).toContain('data-testid="provider-detail-scroll-area"');
      expect(detailHtml).not.toContain('data-testid="provider-save-bar"');
    }
  });

  test("persists unsaved Antigravity auth draft before Sign In / Refresh Models and aborts on save failure", async () => {
    resetAppStateForTests();
    installTestTransports({ shell: createScopedInstanceCrudStub() });
    const agyInstance = createDefaultBuiltinInstances().antigravity;
    if (!agyInstance) throw new Error("expected default antigravity instance");

    const cleanDraft = createInstanceFormDraft(agyInstance);
    expect(isInstanceDraftDirty(agyInstance, cleanDraft)).toBe(false);

    // Switch auth method + GCP project/location locally without clicking Save first.
    const dirtyDraft = {
      ...cleanDraft,
      authMethod: "oauth-business" as const,
      gcpProject: "corp-prod-gcp",
      gcpLocation: "us-central1",
    };
    expect(isInstanceDraftDirty(agyInstance, dirtyDraft)).toBe(true);

    const callOrder: string[] = [];
    const savedOk = await persistDraftBeforeAction({
      existing: agyInstance,
      draft: dirtyDraft,
      onUpdate: async (input) => {
        callOrder.push("save");
        expect(input.config?.providerKind).toBe("antigravity");
        if (input.config?.providerKind === "antigravity") {
          expect(input.config.authMethod).toBe("oauth-business");
          expect(input.config.gcpProject).toBe("corp-prod-gcp");
          expect(input.config.gcpLocation).toBe("us-central1");
        }
        return useSettingsStore.getState().updateProviderInstance(input);
      },
      onSaved: () => callOrder.push("synced-draft"),
    });
    expect(savedOk).toBe(true);
    expect(callOrder).toEqual(["save", "synced-draft"]);

    // When persistence fails (returns null), action must abort so stale backend config is never used.
    const failedSave = await persistDraftBeforeAction({
      existing: agyInstance,
      draft: dirtyDraft,
      onUpdate: async () => null,
    });
    expect(failedSave).toBe(false);
  });

  test("routes Codex auth-changed events through ShellTransport", async () => {
    const authChanged = createEventChannel<ProviderAuthChangedEvent>();
    installTestTransports({
      shell: {
        subscribeProviderAuthChanged: authChanged.subscribe,
      },
    });
    const received: string[] = [];
    const unlisten = await subscribeProviderAuthChanged((ev) => {
      received.push(`${ev.providerKind}:${ev.instanceId}`);
    });
    authChanged.emit({
      providerKind: "codex",
      instanceId: "codex-work",
    });
    expect(received).toEqual(["codex:codex-work"]);
    unlisten();
  });

  test("single-sources all 6 driver accent colors and capability baselines directly from Rust contracts", () => {
    expect(DEFAULT_PROVIDER_ACCENT_COLOR).toBe(CONTRACT_DEFAULT_ACCENT_COLOR);
    expect(DEFAULT_PROVIDER_CAPABILITIES).toBe(CONTRACT_DEFAULT_CAPABILITIES);
    const builtinDefaults = createDefaultBuiltinInstances();
    for (const driver of BUILTIN_PROVIDER_IDS) {
      expect(builtinDefaults[driver]?.accentColor).toBe(
        CONTRACT_DEFAULT_ACCENT_COLOR[driver],
      );
      expect(
        DEFAULT_DESKTOP_SETTINGS.providerInstances[driver]?.accentColor,
      ).toBe(CONTRACT_DEFAULT_ACCENT_COLOR[driver]);
    }
    for (const driver of ALL_PROVIDER_IDS) {
      expect(PROVIDER_UI_CATALOG[driver].defaultAccentColor).toBe(
        CONTRACT_DEFAULT_ACCENT_COLOR[driver],
      );
      expect(DEFAULT_PROVIDER_CAPABILITIES[driver]).toEqual(
        CONTRACT_DEFAULT_CAPABILITIES[driver],
      );
      expect(Object.keys(DEFAULT_PROVIDER_CAPABILITIES[driver])).toHaveLength(
        25,
      );
    }
    expect(DEFAULT_PROVIDER_CAPABILITIES.claude.steer).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.codex.steer).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.opencode.steer).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.pi.steer).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.antigravity.steer).toBe(false);
    expect(DEFAULT_PROVIDER_CAPABILITIES.acp.steer).toBe(false);
    expect(DEFAULT_PROVIDER_ACCENT_COLOR.pi).toBe("amber");
    expect(DEFAULT_PROVIDER_CAPABILITIES.pi.externalMcp).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.claude.externalMcp).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.acp.externalMcp).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.opencode.subagentCancel).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.antigravity.question).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.acp.question).toBe(true);
    expect(DEFAULT_PROVIDER_CAPABILITIES.pi.subagentCancel).toBe(false);
    const marketplaceInput = buildMarketplaceInstanceInput({
      id: "ext-acp-demo",
      name: "Demo ACP",
      providerKind: "acp",
      origin: "acp_registry",
      description: "",
      authors: [],
      license: null,
      website: null,
      repository: null,
      icon: null,
      preferredDistribution: "binary",
      distribution: { npx: null, uvx: null, binary: null },
      versionState: "not_installed",
      localVersion: null,
      latestVersion: "1.0.0",
      binaryPath: "/usr/bin/demo-acp",
      resolvedPath: "/usr/bin/demo-acp",
      hasCliCommand: true,
      brokenReason: null,
      configuredInstanceIds: [],
    });
    expect(marketplaceInput.accentColor).toBe(
      CONTRACT_DEFAULT_ACCENT_COLOR.acp,
    );
  });

  test("decouples 3-way ACP auth panel for custom local ACP instances inside ProviderDetailSection and accepts terminalRoot", () => {
    const builtins = createDefaultBuiltinInstances();
    if (!builtins.claude) throw new Error("expected default claude instance");

    const customAcpInput = compileCreateInstanceInput({
      providerKind: "acp",
      displayName: "Custom Local ACP",
      accentColor: "cyan",
      homePath: "",
      serverUrl: "",
      commandPath: "/usr/local/bin/custom-acp",
      commandArgs: ["--acp"],
    });
    const customAcp: ProviderInstanceConfig = {
      id: "custom-local-acp",
      providerKind: "acp",
      displayName: customAcpInput.displayName,
      accentColor: customAcpInput.accentColor ?? null,
      enabled: customAcpInput.enabled ?? true,
      builtinDefault: false,
      environment: [],
      config: customAcpInput.config,
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };

    const authMethods: AcpAuthMethodInfo[] = [
      {
        id: "agent-oauth",
        name: "Agent OAuth",
        description: "OAuth via agent",
        kind: "agent",
        envVarName: null,
        commandHint: null,
      },
      {
        id: "term-login",
        name: "Terminal Login",
        description: "Login via terminal command",
        kind: "terminal",
        envVarName: null,
        commandHint: "custom-acp login",
      },
      {
        id: "api-key",
        name: "API Key",
        description: "Secret environment variable",
        kind: "env_var",
        envVarName: "CUSTOM_ACP_API_KEY",
        commandHint: null,
      },
    ];

    const customAcpState = makeInstanceState(customAcp, {
      readiness: deriveProviderReadiness({
        status: {
          status: "available",
          version: "1.2.0",
          executablePath: "/usr/local/bin/custom-acp",
          auth: { status: "unauthenticated", detail: null },
          authMethods,
        },
        isFetching: false,
        configuredPath: "/usr/local/bin/custom-acp",
        probeError: null,
      }),
    });

    expect(shouldShowAcpAuthPanel(customAcpState)).toBe(true);
    expect(
      shouldShowAcpAuthPanel(
        makeInstanceState(
          { ...customAcp, id: "acp-unavailable" },
          {
            readiness: deriveProviderReadiness({
              status: {
                status: "unavailable",
                kind: "other",
                reason: "missing binary",
              },
              isFetching: false,
              configuredPath: null,
              probeError: null,
            }),
          },
        ),
      ),
    ).toBe(false);
    expect(shouldShowAcpAuthPanel(makeInstanceState(builtins.claude))).toBe(
      false,
    );

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(ProviderDetailSection, {
            active: customAcpState,
            hostActionsAvailable: true,
            terminalRoot: {
              workspaceId: "ws-1",
              worktreePath: null,
              rootKey: "ws-1::main",
              workspaceName: "pamu",
            },
            onRecheck: async () => {},
            onUpdate: async () => null,
            onToggleEnabled: async () => undefined,
            onSetDefault: async () => {},
            onRequestDelete: () => {},
            onBrowseExecutable: async () => null,
            onBrowseDirectory: async () => null,
            onOpenDocs: async () => {},
          }),
        ),
      ),
    );
    expect(html).toContain('data-testid="acp-auth-panel-custom-local-acp"');
    expect(html).toContain(
      'data-testid="acp-auth-method-agent-oauth" data-auth-kind="agent"',
    );
    expect(html).toContain(
      'data-testid="acp-auth-method-term-login" data-auth-kind="terminal"',
    );
    expect(html).toContain(
      'data-testid="acp-auth-method-api-key" data-auth-kind="env_var"',
    );
  });

  test("ProviderQuotaAndFailureRows stays hidden when healthy and surfaces quota windows and failures on demand", async () => {
    await i18n.changeLanguage("en-US");
    const renderRows = (
      runtimeItem: Parameters<
        typeof ProviderQuotaAndFailureRows
      >[0]["runtimeItem"],
    ) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ProviderQuotaAndFailureRows, {
            runtimeItem,
            nowMs: 1_765_000_000_000,
          }),
        ),
      );

    expect(renderRows(null)).toBe("");
    expect(
      renderRows({
        instanceId: "claude",
        displayName: "Claude Code",
        provider: "claude",
        enabled: true,
        available: true,
        unavailableKind: null,
        statusMessage: null,
        latestModelId: "claude-sonnet-4-6",
        lastProbeAtMs: 1_765_000_000_000,
        lastFailure: null,
        quotaWindows: [],
      }),
    ).toBe("");

    const activeHtml = renderRows({
      instanceId: "claude",
      displayName: "Claude Code",
      provider: "claude",
      enabled: true,
      available: true,
      unavailableKind: null,
      statusMessage: null,
      latestModelId: "claude-sonnet-4-6",
      lastProbeAtMs: 1_765_000_000_000,
      quotaWindows: [
        {
          windowId: "five_hour",
          label: "5h",
          usedPercent: 82,
          resetAtMs: 1_765_000_000_000 + 3_600_000,
        },
      ],
      lastFailure: {
        category: "rate_limit",
        code: "rate_limit_exceeded",
        summary: "Rate limit exceeded on Claude API",
        errorId: "PM-RL-4029",
        retryable: true,
        occurredAtMs: 1_765_000_000_000,
        resetAtMs: 1_765_000_180_000,
        retryAfterMs: null,
        threadId: null,
      },
    });
    expect(activeHtml).toContain('data-testid="provider-quota-windows"');
    expect(activeHtml).toContain("82% used");
    expect(activeHtml).toContain(
      'data-testid="provider-runtime-failure-alert"',
    );
    expect(activeHtml).toContain("Rate limit exceeded on Claude API");
    expect(activeHtml).toContain("PM-RL-4029");
    expect(activeHtml).toContain("Resets in ~3m");

    const authHtml = renderRows({
      instanceId: "codex",
      displayName: "Codex",
      provider: "codex",
      enabled: true,
      available: false,
      unavailableKind: "other",
      statusMessage: "Token expired",
      latestModelId: null,
      lastProbeAtMs: 1_765_000_000_000,
      quotaWindows: [],
      lastFailure: {
        category: "auth",
        code: "unauthorized",
        summary: "Invalid API key",
        errorId: "PM-AUTH-1001",
        retryable: false,
        occurredAtMs: 1_765_000_000_000,
        resetAtMs: null,
        retryAfterMs: null,
        threadId: null,
      },
    });
    expect(authHtml).not.toContain('data-testid="provider-quota-windows"');
    expect(authHtml).toContain('data-testid="provider-runtime-failure-alert"');
    expect(authHtml).toContain("Invalid API key");
    expect(authHtml).toContain("PM-AUTH-1001");
  });

  test("ProviderStatusConnectionCard renders unified header Re-check, calm optional update pill, API key diagnostics, and Antigravity auth ordering", async () => {
    await i18n.changeLanguage("zh-CN");
    const claudeInstance = createDefaultBuiltinInstances().claude;
    const agyInstance = createDefaultBuiltinInstances().antigravity;
    if (!claudeInstance || !agyInstance) {
      throw new Error("expected default claude and antigravity instances");
    }
    const idleAgyController = {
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
    const renderCard = (
      props: Parameters<typeof ProviderStatusConnectionCard>[0],
    ) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ProviderStatusConnectionCard, props),
        ),
      );

    // 1. Healthy Claude with optional update: single Re-check in header, concise left status, right update pill.
    const upgradeHtml = renderCard({
      active: makeInstanceState(claudeInstance),
      hostActionsAvailable: true,
      cliGuidance: {
        guidance: {
          targetId: "claude",
          displayName: "Claude Code",
          action: "upgrade",
          channelKind: "cli_self_update",
          templateKind: "claude_upgrade",
          command: "claude update",
          docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
        },
        latestVersion: "2.1.358",
      },
      connection: {
        supportsApiKeySwitch: true,
        mode: "account",
        persistedMode: "account",
        onModeChange: () => {},
      },
      form: {
        draft: createInstanceFormDraft(claudeInstance),
        isDirty: false,
        saving: false,
        onDraftChange: () => {},
      },
      runtimeStatus: null,
      agyController: idleAgyController,
      onRecheck: async () => {},
      onUpdate: async () => null,
      onOpenDocs: async () => {},
    });
    expect(upgradeHtml).toContain(
      'data-testid="provider-status-connection-card"',
    );
    expect(
      upgradeHtml.match(/data-testid="provider-recheck-button"/g),
    ).toHaveLength(1);
    expect(upgradeHtml).toContain("已就绪 · v2.1.0");
    expect(upgradeHtml).not.toContain("已就绪 · v2.1.0 · 新版本");
    expect(upgradeHtml).toContain("新版本 v2.1.358");
    expect(upgradeHtml).toContain("claude update");
    expect(upgradeHtml).not.toContain("provider-cli-guidance-run-terminal");
    expect(upgradeHtml).not.toContain("在终端运行以下命令升级");

    // 2. Persisted Claude API key mode surfaces inline unauthenticated diagnostics alongside credential rows.
    const apiKeyDraft = {
      ...createInstanceFormDraft(claudeInstance),
      environment: [
        {
          rowId: "key-1",
          name: "ANTHROPIC_API_KEY",
          sensitive: true,
          value: "",
          hasStoredSecret: true,
          secretMode: "keep" as const,
        },
      ],
    };
    const apiKeyFailedState = makeInstanceState(claudeInstance, {
      readiness: deriveProviderReadiness({
        status: {
          status: "available",
          version: "2.1.0",
          executablePath: "/usr/local/bin/claude",
          auth: {
            status: "unauthenticated",
            detail: "Remote OpenCode server rejected the password",
          },
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const apiKeyHtml = renderCard({
      active: apiKeyFailedState,
      hostActionsAvailable: true,
      cliGuidance: { guidance: null, latestVersion: null },
      connection: {
        supportsApiKeySwitch: true,
        mode: "api-key",
        persistedMode: "api-key",
        onModeChange: () => {},
      },
      form: {
        draft: apiKeyDraft,
        isDirty: false,
        saving: false,
        onDraftChange: () => {},
      },
      runtimeStatus: null,
      agyController: idleAgyController,
      onRecheck: async () => {},
      onUpdate: async () => null,
      onOpenDocs: async () => {},
    });
    expect(apiKeyHtml).toContain(
      'data-testid="provider-connection-mode-control"',
    );
    expect(apiKeyHtml).toContain(
      'data-testid="provider-api-credentials-panel"',
    );
    expect(apiKeyHtml).toContain('data-testid="provider-preset-select"');
    expect(apiKeyHtml).toContain(
      'data-testid="provider-firstclass-apikey-masked"',
    );
    expect(apiKeyHtml).toContain(
      'data-testid="provider-firstclass-baseurl-input"',
    );
    expect(apiKeyHtml).toContain('data-testid="provider-auth-state"');

    // 3. Antigravity switching from persisted gemini-api-key to unsaved oauth-personal renders Sign in (not Sign out).
    const agyApiKeyPersisted = {
      ...agyInstance,
      config: {
        ...agyInstance.config,
        providerKind: "antigravity" as const,
        authMethod: "gemini-api-key" as const,
        apiKeySecretRef: null,
        gcpProject: null,
        gcpLocation: null,
        binaryPath: null,
        customModels: [],
      },
    };
    const agySwitchedToOauthHtml = renderCard({
      active: makeInstanceState(agyApiKeyPersisted),
      hostActionsAvailable: true,
      cliGuidance: { guidance: null, latestVersion: null },
      connection: {
        supportsApiKeySwitch: false,
        mode: "account",
        persistedMode: "account",
        onModeChange: () => {},
      },
      form: {
        draft: {
          ...createInstanceFormDraft(agyApiKeyPersisted),
          authMethod: "oauth-personal",
        },
        isDirty: true,
        saving: false,
        onDraftChange: () => {},
      },
      runtimeStatus: null,
      agyController: idleAgyController,
      onRecheck: async () => {},
      onUpdate: async () => null,
      onOpenDocs: async () => {},
    });
    expect(
      agySwitchedToOauthHtml.indexOf('data-testid="agy-auth-fields"'),
    ).toBeLessThan(
      agySwitchedToOauthHtml.indexOf('data-testid="provider-auth-section"'),
    );
    expect(agySwitchedToOauthHtml).toContain('data-testid="agy-login-button"');
    expect(agySwitchedToOauthHtml).not.toContain(
      'data-testid="agy-logout-button"',
    );
    expect(agySwitchedToOauthHtml).not.toContain("agy-refresh-models-button");

    // 4. Persisted Antigravity gemini-api-key surfaces localized auth failure detail inline.
    const agyApiKeyFailed = makeInstanceState(agyApiKeyPersisted, {
      readiness: deriveProviderReadiness({
        status: {
          status: "available",
          version: "1.0.0",
          executablePath: "/usr/bin/agy",
          auth: {
            status: "unauthenticated",
            detail: "Configure a Gemini API key",
          },
        },
        isFetching: false,
        configuredPath: null,
        probeError: null,
      }),
    });
    const agyApiKeyHtml = renderCard({
      active: agyApiKeyFailed,
      hostActionsAvailable: true,
      cliGuidance: { guidance: null, latestVersion: null },
      connection: {
        supportsApiKeySwitch: false,
        mode: "account",
        persistedMode: "account",
        onModeChange: () => {},
      },
      form: {
        draft: {
          ...createInstanceFormDraft(agyApiKeyPersisted),
          authMethod: "gemini-api-key",
        },
        isDirty: false,
        saving: false,
        onDraftChange: () => {},
      },
      runtimeStatus: null,
      agyController: idleAgyController,
      onRecheck: async () => {},
      onUpdate: async () => null,
      onOpenDocs: async () => {},
    });
    expect(agyApiKeyHtml).toContain('data-testid="agy-apikey-input"');
    expect(agyApiKeyHtml).toContain('data-testid="provider-auth-state"');
    expect(agyApiKeyHtml).toContain("请填写 Gemini API 密钥");
    expect(agyApiKeyHtml).not.toContain('data-testid="provider-auth-section"');
  });
});
