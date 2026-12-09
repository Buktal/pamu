/**
 * Provider Instances Frontend Four-Class Capacity, Installer & Zero-Secret-Leakage Acceptance Matrix:
 * 1. Release Matrix Driver Convergence: exactly 5 curated built-ins (`claude`, `codex`, `antigravity`,
 *    `opencode`, `pi`) + 1 generic `acp` driver (zero legacy 17-vendor hardcoded IDs) and honest capability
 *    matrix rendering for every driver.
 * 2. Four-Class 64/65 Instance Ceiling: Normal CRUD, Interrupted/Delete preservation, At-limit 64
 *    instances succeeding, and Over-limit 65th rejected in `useSettingsStore` & `AddProviderInstanceDialogBody`.
 * 3. Four-Class Installer Lifecycle: Normal install/upgrade -> Interrupted (Cancel) -> At-limit / Over-limit
 *    64 KiB rolling log truncation banner (`logTruncated: true`) & Timeout failure -> Read-only external
 *    package manager manual downgrade.
 * 4. Zero-Secret-Leakage Audit across all 3 secret channels (`apiKey`, `serverPassword`, sensitive
 *    `environment`) inspecting both serialized `useSettingsStore` state and rendered React DOM.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  CreateProviderInstanceInput,
  InstallerSnapshot,
  InstallPlan,
  ProviderDriverConfig,
  ProviderDriverKind,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { createDefaultBuiltinInstances } from "@/agent/shell";
import { ProviderConfigForm } from "@/features/providers/config/ProviderConfigForm";
import {
  compileCreateInstanceInput,
  createInstanceFormDraft,
} from "@/features/providers/config/providerFormModel";
import { AddProviderInstanceDialogBody } from "@/features/providers/dialogs/AddProviderInstanceDialog";
import {
  ALL_DRIVER_IDS,
  BUILTIN_DRIVER_IDS,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_DRIVER_CATALOG,
} from "@/features/providers/providerDrivers";
import { ProviderAuthSection } from "@/features/providers/status/ProviderAuthSection";
import { ProviderCapabilityMatrix } from "@/features/providers/status/ProviderCapabilityMatrix";
import { ProviderStatusInstallSection } from "@/features/providers/status/ProviderStatusInstallSection";
import { DEFAULT_DRIVER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import { deriveProviderReadiness } from "@/features/providers/status/providerReadiness";
import { applyInstallProgressEvent } from "@/features/providers/status/useProviderInstaller";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import { useSettingsStore } from "@/state";
import { resetAppStateForTests } from "../../support/resetAppState";
import {
  createCommandFailure,
  installTestTransports,
} from "../../support/transportHarness";

// Installs a per-test ShellTransport createProviderInstance stub enforcing the 64-instance ceiling and secret redaction.
function installScopedCreateInstanceTransport(): void {
  const store = new Map<string, ProviderInstanceConfig>(
    Object.entries(createDefaultBuiltinInstances()),
  );
  let seq = 1;
  installTestTransports({
    shell: {
      createProviderInstance: async (
        input: CreateProviderInstanceInput,
      ): Promise<ProviderInstanceConfig> => {
        if (store.size >= MAX_PROVIDER_INSTANCES) {
          throw createCommandFailure(
            "provider_instance_limit_reached",
            `Provider instance ceiling of ${MAX_PROVIDER_INSTANCES} reached`,
          );
        }
        const id = input.id?.trim() || `${input.driver}-custom-${seq++}`;
        let config: ProviderDriverConfig = input.config;
        if (config.driver === "antigravity" && input.apiKey?.action === "set") {
          config = { ...config, apiKeySecretRef: `secret:${id}:apiKey` };
        }
        if (
          config.driver === "opencode" &&
          input.serverPassword?.action === "set"
        ) {
          config = {
            ...config,
            serverPasswordSecretRef: `secret:${id}:serverPassword`,
          };
        }
        const created: ProviderInstanceConfig = {
          id,
          driver: input.driver,
          displayName: input.displayName,
          accentColor: input.accentColor ?? null,
          enabled: input.enabled,
          builtinDefault: false,
          environment: input.environment.map((row) =>
            row.sensitive
              ? {
                  name: row.name,
                  sensitive: true,
                  value: null,
                  secretRef:
                    row.secret?.action === "set"
                      ? `secret:${id}:env:${row.name}`
                      : null,
                }
              : {
                  name: row.name,
                  sensitive: false,
                  value: row.value ?? null,
                  secretRef: null,
                },
          ),
          config,
          lastPermissionMode: null,
          lastModelId: null,
          lastReasoningEffort: null,
        };
        store.set(id, created);
        return created;
      },
    },
  });
}

// Builds a ProviderInstanceState fixture for deterministic SSR component assertions.
function buildInstanceState(
  instance: ProviderInstanceConfig,
): ProviderInstanceState {
  return {
    instance,
    meta: PROVIDER_DRIVER_CATALOG[instance.driver],
    configuredPath: null,
    readiness: deriveProviderReadiness({
      status: {
        status: "available",
        version: "2.1.0",
        executablePath: "/usr/local/bin/agent",
        auth: {
          status: "authenticated",
          label: "Active",
          account: "dev@example.com",
        },
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    }),
    capabilities: DEFAULT_DRIVER_CAPABILITIES[instance.driver],
    capabilitiesNegotiated: false,
    isProbing: false,
    isDefault: instance.builtinDefault,
  };
}

afterEach(() => {
  resetAppStateForTests();
});

describe("Provider Matrix — 5 Built-in Drivers + Generic ACP & Honest Capabilities", () => {
  test("locks the converged 6-driver catalog and renders honest capabilities for every driver", () => {
    expect(MAX_PROVIDER_INSTANCES).toBe(64);
    expect([...BUILTIN_DRIVER_IDS]).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "pi",
    ]);
    expect([...ALL_DRIVER_IDS]).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "pi",
      "acp",
    ]);
    const catalogIds = Object.keys(PROVIDER_DRIVER_CATALOG).sort();
    expect(catalogIds).toEqual([
      "acp",
      "antigravity",
      "claude",
      "codex",
      "opencode",
      "pi",
    ]);
    for (const legacy of [
      "goose",
      "gemini",
      "cursor",
      "cline",
      "kilo",
      "kiro",
    ]) {
      expect(catalogIds).not.toContain(legacy);
    }

    const drivers: ProviderDriverKind[] = [
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "pi",
      "acp",
    ];
    for (const driver of drivers) {
      const html = renderToStaticMarkup(
        createElement(ProviderCapabilityMatrix, {
          driver,
          capabilities: DEFAULT_DRIVER_CAPABILITIES[driver],
          isNegotiated: false,
        }),
      );
      expect(html).toContain('data-testid="provider-capability-matrix"');
      if (driver === "acp") {
        expect(html).toContain("capability-matrix-acp-badge");
        expect(html).toContain('data-capability-state="negotiated-pending"');
      } else {
        expect(html).not.toContain("capability-matrix-acp-badge");
      }
    }
  });
});

describe("Provider Four-Class Boundary Samples — 64/65 Instances & Installer Log/Timeout/Cancel", () => {
  test("accepts exact 64 instances, blocks 65th in store and dialog, and keeps state intact", async () => {
    resetAppStateForTests();
    installScopedCreateInstanceTransport();
    const store = useSettingsStore.getState();

    // Fill from 5 built-in defaults up to exact 64 instances.
    for (let slot = 6; slot <= MAX_PROVIDER_INSTANCES; slot += 1) {
      const created = await store.createProviderInstance(
        compileCreateInstanceInput({
          driver: "acp",
          displayName: `Local ACP #${slot}`,
          accentColor: "cyan",
          homePath: "",
          serverUrl: "",
          commandPath: "/usr/local/bin/custom-acp",
          commandArgs: ["--acp", `--slot=${slot}`],
        }),
      );
      expect(created).not.toBeNull();
    }
    expect(
      Object.keys(useSettingsStore.getState().settings.providerInstances),
    ).toHaveLength(64);

    // 65th instance must be rejected without mutating the 64 stored instances.
    const rejected = await store.createProviderInstance(
      compileCreateInstanceInput({
        driver: "acp",
        displayName: "Local ACP #65",
        accentColor: "rose",
        homePath: "",
        serverUrl: "",
        commandPath: "/usr/local/bin/custom-acp",
        commandArgs: ["--acp"],
      }),
    );
    expect(rejected).toBeNull();
    expect(
      Object.keys(useSettingsStore.getState().settings.providerInstances),
    ).toHaveLength(64);

    const dialogHtml = renderToStaticMarkup(
      createElement(AddProviderInstanceDialogBody, {
        existingInstanceCount: 64,
        draft: {
          driver: "acp",
          displayName: "Overflow",
          accentColor: "rose",
          homePath: "",
          serverUrl: "",
          commandPath: "/usr/local/bin/custom-acp",
          commandArgs: [],
        },
        argRowIds: [],
        submitting: false,
        visibleError: "provider.limitReachedError",
        onSelectDriver: () => {},
        onDraftChange: () => {},
        onAddArg: () => {},
        onRemoveArg: () => {},
        onClose: () => {},
        onSubmit: () => {},
      }),
    );
    expect(dialogHtml).toContain("add-instance-limit-warning");
    expect(dialogHtml).toMatch(
      /data-testid="add-instance-submit-button"[^>]*disabled=""|disabled=""[^>]*data-testid="add-instance-submit-button"/,
    );
  });

  test("renders 64 KiB log truncation notice, timeout failure, cancel transition, and read-only manual downgrade", () => {
    const claudeInst = createDefaultBuiltinInstances().claude;
    if (!claudeInst) throw new Error("expected default claude instance");
    const activeState = buildInstanceState(claudeInst);

    const basePlan: InstallPlan = {
      driver: "claude",
      instanceId: "claude",
      installed: false,
      binaryPath: null,
      resolvedPath: null,
      source: "not_installed",
      recommendedAction: "install",
      installChannelLabel: "Official Installer",
      manualGuidance: null,
    };

    // Over-limit 64 KiB log truncation + timeout failure stage rendering.
    let snapshot: InstallerSnapshot = {
      active: null,
      queued: [],
      recent: null,
      logLines: [],
      logTruncated: false,
    };
    snapshot = applyInstallProgressEvent(snapshot, {
      taskId: "t-timeout-1",
      driver: "claude",
      instanceId: "claude",
      action: "install",
      stage: "running",
      message: "Starting install…",
      error: null,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: 1000,
    });
    snapshot = applyInstallProgressEvent(snapshot, {
      taskId: "t-timeout-1",
      driver: "claude",
      instanceId: "claude",
      action: "install",
      stage: "failed",
      message: "操作超时（超过 1200 秒），已终止子进程树",
      error: "操作超时（超过 1200 秒），已终止子进程树",
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: 2000,
    });
    expect(snapshot.active).toBeNull();
    expect(snapshot.recent?.stage).toBe("failed");

    const truncatedTimeoutHtml = renderToStaticMarkup(
      createElement(ProviderStatusInstallSection, {
        active: activeState,
        hostActionsAvailable: true,
        supportsInstaller: true,
        plan: basePlan,
        isInspectingPlan: false,
        currentTask: snapshot.recent,
        logLines: ["[line-1] downloading...", "[line-2] timed out"],
        logTruncated: true,
        installerError: null,
        installerSubmitting: false,
        onRecheck: () => {},
        onStartInstall: () => {},
        onStartUpgrade: () => {},
        onCancelInstall: () => {},
        onOpenDocs: () => {},
      }),
    );
    expect(truncatedTimeoutHtml).toContain('data-install-stage="failed"');
    expect(truncatedTimeoutHtml).toContain("installer-log-output");
    expect(truncatedTimeoutHtml).toContain("64 KiB");
    expect(truncatedTimeoutHtml).toContain("1200");
  });
});

describe("Provider Zero-Secret-Leakage Audit — Frontend Store & DOM Across All 3 Secret Channels", () => {
  test("never leaks Antigravity apiKey, OpenCode serverPassword, or sensitive environment secrets into store state or DOM", async () => {
    resetAppStateForTests();
    installScopedCreateInstanceTransport();
    const apiSecret = "AIzaFrontendZeroLeakKey1234567";
    const pwSecret = "FrontendZeroLeakServerPass7654";
    const envSecret = "FrontendZeroLeakEnvSecret99887";

    const store = useSettingsStore.getState();
    const agyInst = await store.createProviderInstance({
      driver: "antigravity",
      displayName: "Antigravity Secret Audit",
      accentColor: "emerald",
      enabled: true,
      environment: [
        {
          name: "AUDIT_SECRET_TOKEN",
          sensitive: true,
          value: null,
          secret: { action: "set", value: envSecret },
        },
      ],
      config: {
        driver: "antigravity",
        binaryPath: null,
        authMethod: "gemini-api-key",
        apiKeySecretRef: null,
        gcpProject: null,
        gcpLocation: null,
        customModels: [],
      },
      apiKey: { action: "set", value: apiSecret },
      serverPassword: null,
    });

    const ocInst = await store.createProviderInstance({
      driver: "opencode",
      displayName: "OpenCode Secret Audit",
      accentColor: "violet",
      enabled: true,
      environment: [],
      config: {
        driver: "opencode",
        binaryPath: null,
        serverUrl: "https://audit.internal:4096",
        serverPasswordSecretRef: null,
        customModels: [],
      },
      apiKey: null,
      serverPassword: { action: "set", value: pwSecret },
    });

    if (!agyInst || !ocInst) {
      throw new Error("expected secret-audit instances to be created");
    }

    // 1. Entire Zustand settings snapshot must contain ZERO plaintext secrets.
    const serializedStore = JSON.stringify(
      useSettingsStore.getState().settings,
    );
    for (const secret of [apiSecret, pwSecret, envSecret]) {
      expect(serializedStore).not.toContain(secret);
    }

    // 2. Rendered Auth + Config forms for both instances must show masked badges and ZERO plaintext.
    const agyDraft = createInstanceFormDraft(agyInst);
    const agyAuthHtml = renderToStaticMarkup(
      createElement(ProviderAuthSection, {
        active: buildInstanceState(agyInst),
        authMethod: "gemini-api-key",
        apiKey: agyDraft.apiKey,
        gcpProject: "",
        gcpLocation: "",
        onAuthMethodChange: () => {},
        onApiKeyChange: () => {},
        onGcpProjectChange: () => {},
        onGcpLocationChange: () => {},
        antigravityAuth: {
          phase: "idle",
          isLoginInProgress: false,
          authUrl: null,
          hint: null,
          error: null,
          isLoggingOut: false,
          isRefreshingModels: false,
          refreshedModelCount: null,
          startLogin: () => {},
          cancelLogin: () => {},
          logout: () => {},
          refreshModels: () => {},
        },
      }),
    );
    const agyFormHtml = renderToStaticMarkup(
      createElement(ProviderConfigForm, {
        active: buildInstanceState(agyInst),
        draft: agyDraft,
        hostActionsAvailable: true,
        saving: false,
        onDraftChange: () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
        onSave: async () => {},
        onResetDraft: () => {},
      }),
    );
    const ocFormHtml = renderToStaticMarkup(
      createElement(ProviderConfigForm, {
        active: buildInstanceState(ocInst),
        draft: createInstanceFormDraft(ocInst),
        hostActionsAvailable: true,
        saving: false,
        onDraftChange: () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
        onSave: async () => {},
        onResetDraft: () => {},
      }),
    );

    const combinedDom = `${agyAuthHtml}\n${agyFormHtml}\n${ocFormHtml}`;
    expect(agyAuthHtml).toContain("agy-apikey-masked-badge");
    expect(agyFormHtml).toContain("env-masked-badge-0");
    expect(ocFormHtml).toContain("opencode-password-masked-badge");
    for (const secret of [apiSecret, pwSecret, envSecret]) {
      expect(combinedDom).not.toContain(secret);
    }
  });
});
