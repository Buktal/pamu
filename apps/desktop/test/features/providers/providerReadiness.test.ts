/**
 * Unit tests for multi-instance provider readiness, catalog grouping/labeling,
 * structured diagnostics (Claude 3-part, OpenCode 1.x, Pi launchArgs),
 * onboarding/active-instance resolution, and honest Capability Matrix derivation.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type {
  ProviderCapabilities,
  ProviderInstanceConfig,
  ProviderStatus,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createCommandFailure,
  installTestTransports,
} from "#test/support/transportHarness";
import {
  BUILTIN_PROVIDER_IDS,
  createDefaultProviderConfig,
  MAX_PROVIDER_INSTANCES,
  orderProviderInstances,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveInstanceSwitcherLabel,
} from "@/features/providers/providerDescriptorUi";
import {
  localizeProviderAuthLabel,
  localizeProviderDiagnostic,
} from "@/features/providers/status/localizeProviderProbe";
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  resolveEffectiveCapabilities,
} from "@/features/providers/status/providerCapabilitiesModel";
import {
  deriveProviderReadiness,
  formatProviderVersion,
  hasAnyWorkbenchReadyInstance,
  type InstanceReadinessMap,
  isInitialOnboardingProbing,
  normalizePathInput,
  resolveActiveInstanceId,
  resolveGuidanceAction,
  shouldShowFirstLaunchOnboarding,
  stripWindowsVerbatimPrefix,
} from "@/features/providers/status/providerReadiness";
import { useProviderInstances } from "@/features/providers/status/useProviderInstances";
import i18n from "@/i18n";
import { usageQueryKey, useSettingsStore } from "@/state";
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

const DEFAULT_INSTANCES = Object.values(createDefaultBuiltinInstances());

const MISSING = deriveProviderReadiness({
  status: {
    status: "unavailable",
    kind: "notOnPath",
    reason: "在 PATH 中找不到 codex",
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

const CHECKING = deriveProviderReadiness({
  status: undefined,
  isFetching: true,
  configuredPath: null,
  probeError: null,
});

const UNAUTH = deriveProviderReadiness({
  status: {
    status: "available",
    version: "1.0.0",
    executablePath: "/usr/bin/cli",
    auth: { status: "unauthenticated", detail: null },
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

const UNKNOWN = deriveProviderReadiness({
  status: {
    status: "available",
    version: "1.5.9",
    executablePath: "/usr/bin/agy",
    auth: { status: "unknown", detail: null },
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

const READY = deriveProviderReadiness({
  status: {
    status: "available",
    version: "2.1.0",
    executablePath: "/usr/bin/claude",
    auth: {
      status: "authenticated",
      label: "Claude Max",
      account: "dev@example.com",
    },
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

describe("normalizePathInput", () => {
  test("trims whitespace and strips matching quotes", () => {
    expect(normalizePathInput("   ")).toBeNull();
    expect(normalizePathInput('  "C:\\Tools\\codex.exe"  ')).toBe(
      "C:\\Tools\\codex.exe",
    );
    expect(normalizePathInput("'/usr/local/bin/agy'")).toBe(
      "/usr/local/bin/agy",
    );
  });
});

describe("deriveProviderReadiness and structured diagnostics", () => {
  test("distinguishes missing CLI, invalid custom path, Claude Node/Bridge checks, and OpenCode 1.x upgrade alert", () => {
    expect(MISSING.kind).toBe("cli-missing");
    expect(MISSING.cliAvailable).toBe(false);

    const invalid = deriveProviderReadiness({
      status: {
        status: "unavailable",
        kind: "executableNotFound",
        reason: "找不到可执行的 claude：C:\\bad\\claude.exe",
      },
      isFetching: false,
      configuredPath: "C:\\bad\\claude.exe",
      probeError: null,
    });
    expect(invalid.kind).toBe("path-invalid");

    const opencodeV1 = deriveProviderReadiness({
      status: {
        status: "unavailable",
        kind: "other",
        reason: "检测到 OpenCode 1.x，请升级至 2.x",
        diagnostics: [
          {
            code: "opencode_v1_unsupported",
            severity: "error",
            summary: "OpenCode 1.x is no longer supported; upgrade to 2.x",
            detail: "Detected version 1.4.2",
          },
        ],
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    });
    expect(opencodeV1.kind).toBe("cli-unavailable");
    expect(opencodeV1.diagnostics).toHaveLength(1);
    expect(opencodeV1.diagnostics[0]?.code).toBe("opencode_v1_unsupported");

    const claudeDiagnostics = deriveProviderReadiness({
      status: {
        status: "unavailable",
        kind: "other",
        reason: "Claude SDK requires Node.js 18.14+",
        diagnostics: [
          {
            code: "claude_node_too_old",
            severity: "error",
            summary: "Node v20.11.0 < 24",
          },
          {
            code: "claude_bridge_ready",
            severity: "info",
            summary: "Bundled SDK bridge ready",
          },
          {
            code: "claude_cli_ready",
            severity: "info",
            summary: "CLI 2.1.0 found",
          },
        ],
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    });
    expect(claudeDiagnostics.kind).toBe("cli-unavailable");
    expect(claudeDiagnostics.diagnostics).toHaveLength(3);
  });

  test("classifies every backend unavailability message shape identically via the structured kind", () => {
    // Each row pairs the pre-existing backend message shape with the structured
    // `ProviderUnavailableKind` the Rust formatter now attaches, asserting the readiness
    // classification is identical to the previous text-matching behavior.
    const cases: readonly {
      reason: string;
      kind: "executableNotFound" | "notOnPath" | "launchFailed" | "other";
      customPath: string | null;
      expected: "cli-missing" | "path-invalid" | "cli-unavailable";
    }[] = [
      {
        reason: "找不到可执行的 claude：C:\\bad\\claude.exe",
        kind: "executableNotFound",
        customPath: "C:\\bad\\claude.exe",
        expected: "path-invalid",
      },
      {
        reason: "找不到可执行的 agy：/Users/alice/bin/agy",
        kind: "executableNotFound",
        customPath: null,
        expected: "path-invalid",
      },
      {
        reason: "在 PATH 中找不到 codex",
        kind: "notOnPath",
        customPath: null,
        expected: "cli-missing",
      },
      {
        reason: "在 PATH 中找不到 pi",
        kind: "notOnPath",
        customPath: "/usr/local/bin/pi",
        expected: "cli-missing",
      },
      {
        reason: "无法启动 Claude Code：os error 5",
        kind: "launchFailed",
        customPath: "C:\\bad\\claude.exe",
        expected: "path-invalid",
      },
      {
        reason: "无法启动 Codex：os error 5",
        kind: "launchFailed",
        customPath: null,
        expected: "cli-unavailable",
      },
      {
        reason: "ACP 握手探测超时",
        kind: "other",
        customPath: null,
        expected: "cli-unavailable",
      },
      {
        reason: "Claude SDK requires Node.js 18.14 or newer",
        kind: "other",
        customPath: "/opt/node/bin/node",
        expected: "cli-unavailable",
      },
    ];

    for (const { reason, kind, customPath, expected } of cases) {
      const readiness = deriveProviderReadiness({
        status: { status: "unavailable", kind, reason },
        isFetching: false,
        configuredPath: customPath,
        probeError: null,
      });
      expect(readiness.kind).toBe(expected);
      expect(readiness.errorReason).toBe(reason);
    }
  });

  test("classifies transport-level probe failures as generic unavailability while keeping the message", () => {
    const readiness = deriveProviderReadiness({
      status: undefined,
      isFetching: false,
      configuredPath: "C:\\bad\\claude.exe",
      probeError: "找不到指定的 Provider 实例",
    });
    expect(readiness.kind).toBe("cli-unavailable");
    expect(readiness.errorReason).toBe("找不到指定的 Provider 实例");
  });

  test("preserves negotiated capabilities from available status", () => {
    const negotiated: ProviderCapabilities = {
      ...DEFAULT_PROVIDER_CAPABILITIES.acp,
      resume: true,
      imageInline: true,
      modelCatalog: true,
    };
    const readiness = deriveProviderReadiness({
      status: {
        status: "available",
        version: "0.9.0",
        executablePath: "/usr/local/bin/custom-acp",
        auth: { status: "unknown", detail: null },
        capabilities: negotiated,
      },
      isFetching: false,
      configuredPath: "/usr/local/bin/custom-acp",
      probeError: null,
    });
    expect(readiness.negotiatedCapabilities?.resume).toBe(true);
    expect(readiness.negotiatedCapabilities?.imageInline).toBe(true);
    expect(readiness.negotiatedCapabilities?.modelCatalog).toBe(true);
  });
});

describe("multi-instance onboarding, grouping, labeling, and active selection", () => {
  test("covers all 5 built-in drivers plus semantic accent tokens and 64-instance ceiling", () => {
    expect(BUILTIN_PROVIDER_IDS).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "pi",
    ]);
    expect(MAX_PROVIDER_INSTANCES).toBe(64);
    expect(PROVIDER_ACCENT_COLORS).toHaveLength(10);
    for (const color of PROVIDER_ACCENT_COLORS) {
      expect(PROVIDER_ACCENT_DOT_CLASS[color]).toBe(
        `bg-provider-accent-${color}`,
      );
    }
  });

  test("groups 5 built-ins + extra clones separately from generic ACP instances", () => {
    const workClaude: ProviderInstanceConfig = {
      id: "claude-work",
      providerKind: "claude",
      displayName: "Claude Work",
      accentColor: "blue",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: createDefaultProviderConfig("claude"),
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };
    const acpAgent: ProviderInstanceConfig = {
      id: "acp-deepseek",
      providerKind: "acp",
      displayName: "DeepSeek Harness",
      accentColor: "rose",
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

    const ordered = orderProviderInstances([
      acpAgent,
      workClaude,
      ...DEFAULT_INSTANCES,
    ]);
    expect(ordered.map((item) => item.id)).toEqual([
      "claude",
      "claude-work",
      "codex",
      "antigravity",
      "opencode",
      "pi",
      "acp-deepseek",
    ]);
  });

  test("renders clean provider name for single default instance and displayName + accent dot for multi-instance or ACP", () => {
    const claudeDefault = DEFAULT_INSTANCES.find((i) => i.id === "claude");
    if (!claudeDefault) throw new Error("expected default claude instance");
    const singleLabel = resolveInstanceSwitcherLabel(
      claudeDefault,
      DEFAULT_INSTANCES,
      "Claude Code",
    );
    expect(singleLabel).toEqual({
      label: "Claude Code",
      showAccentDot: false,
      showProviderTag: false,
    });

    const claudeWork: ProviderInstanceConfig = {
      ...claudeDefault,
      id: "claude-work",
      displayName: "Work Claude",
      accentColor: "violet",
      builtinDefault: false,
    };
    const multiPool = [...DEFAULT_INSTANCES, claudeWork];
    const defaultInMulti = resolveInstanceSwitcherLabel(
      claudeDefault,
      multiPool,
      "Claude Code",
    );
    expect(defaultInMulti.showAccentDot).toBe(true);
    expect(defaultInMulti.showProviderTag).toBe(true);

    const workLabel = resolveInstanceSwitcherLabel(
      claudeWork,
      multiPool,
      "Claude Code",
    );
    expect(workLabel.label).toBe("Work Claude");
    expect(workLabel.showAccentDot).toBe(true);
  });

  test("evaluates onboarding and active selection strictly across enabled instances", () => {
    const instances = DEFAULT_INSTANCES.map((inst) =>
      inst.id === "claude" ? { ...inst, enabled: false } : inst,
    );
    const map: InstanceReadinessMap = {
      claude: READY,
      codex: MISSING,
      antigravity: MISSING,
      opencode: UNKNOWN,
      pi: UNAUTH,
    };
    // Claude is disabled even though ready -> falls back to enabled usable OpenCode!
    expect(resolveActiveInstanceId("claude", instances, map)).toBe("opencode");
    expect(hasAnyWorkbenchReadyInstance(instances, map)).toBe(true);
    expect(
      isInitialOnboardingProbing({
        hydrated: true,
        onboardingDismissed: false,
        instances,
        readinessMap: { ...map, pi: CHECKING },
      }),
    ).toBe(true);
    expect(
      shouldShowFirstLaunchOnboarding({
        hydrated: true,
        onboardingDismissed: false,
        instances,
        readinessMap: map,
      }),
    ).toBe(true);
  });
});

describe("effective capabilities & status guidance helpers", () => {
  test("prefers negotiated ACP capabilities over static provider baselines", () => {
    const baseline = resolveEffectiveCapabilities({ providerKind: "acp" });
    expect(baseline.isNegotiated).toBe(false);
    expect(baseline.capabilities.textStreaming).toBe(true);
    expect(baseline.capabilities.resume).toBe(false);

    const negotiated = resolveEffectiveCapabilities({
      providerKind: "acp",
      negotiated: {
        ...DEFAULT_PROVIDER_CAPABILITIES.acp,
        resume: true,
        modelCatalog: true,
      },
    });
    expect(negotiated.isNegotiated).toBe(true);
    expect(negotiated.capabilities.resume).toBe(true);
    expect(negotiated.capabilities.modelCatalog).toBe(true);
  });

  test("only requests install/upgrade guidance when missing, unsupported, or update is available, and formats version/paths cleanly", () => {
    expect(stripWindowsVerbatimPrefix("\\\\?\\C:\\Tools\\claude.exe")).toBe(
      "C:\\Tools\\claude.exe",
    );
    expect(formatProviderVersion("2.1.347 (Claude Code)")).toBe("v2.1.347");
    expect(formatProviderVersion(null)).toBeNull();

    expect(resolveGuidanceAction(READY, false)).toBeNull();
    expect(resolveGuidanceAction(READY, true)).toBe("upgrade");
    expect(resolveGuidanceAction(MISSING, false)).toBe("install");
    const ocV1 = deriveProviderReadiness({
      status: {
        status: "unavailable",
        kind: "other",
        reason: "OpenCode 1.x unsupported",
        diagnostics: [
          {
            code: "opencode_v1_unsupported",
            severity: "error",
            summary: "Upgrade OpenCode to 2.x",
          },
        ],
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    });
    expect(resolveGuidanceAction(ocV1, false)).toBe("upgrade");
  });

  test("maps notRequired auth to ready and allows blank commandPath only for registry ACP", async () => {
    const { createInstanceFormDraft, validateEditInstanceDraft } = await import(
      "@/features/providers/config/providerFieldSchema"
    );

    const notReq = deriveProviderReadiness({
      status: {
        status: "available",
        version: "1.2.3",
        executablePath: "/usr/bin/local-acp",
        auth: { status: "notRequired", label: null },
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    });
    expect(notReq.kind).toBe("ready");
    expect(notReq.canEnterWorkbench).toBe(true);

    const registryAcp: ProviderInstanceConfig = {
      id: "acp-reg",
      providerKind: "acp",
      displayName: "Registry ACP",
      accentColor: "slate",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: {
        providerKind: "acp",
        source: "registry",
        agentId: "demo-agent",
        commandPath: null,
        commandArgs: [],
        authMethodId: null,
        distribution: null,
        customModels: [],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };
    expect(
      validateEditInstanceDraft("acp", createInstanceFormDraft(registryAcp), {
        acpSource: "registry",
      }),
    ).toBeNull();
    expect(
      validateEditInstanceDraft("acp", createInstanceFormDraft(registryAcp), {
        acpSource: "local",
      }),
    ).toBe("provider.acpCommandRequired");
  });

  test("localizes claude_node_error and Custom Provider auth label in zh-CN and en-US", async () => {
    await i18n.changeLanguage("zh-CN");
    const tZh = i18n.t.bind(i18n);
    expect(localizeProviderAuthLabel("Custom Provider", tZh)).toBe(
      "自定义服务商",
    );
    const diagZh = localizeProviderDiagnostic(
      {
        code: "claude_node_error",
        severity: "error",
        summary: "Node.js version check timed out",
      },
      tZh,
    );
    expect(diagZh.summary).not.toContain("未检测到可用");
    expect(diagZh.summary).toContain("超时");

    await i18n.changeLanguage("en-US");
    const tEn = i18n.t.bind(i18n);
    expect(localizeProviderAuthLabel("Custom Provider", tEn)).toBe(
      "Custom provider",
    );
    await i18n.changeLanguage("zh-CN");
  });

  test("useProviderInstances recheckAll settles cleanly and invalidates runtime-status even when one probe rejects", async () => {
    const ownerDocument = {
      nodeType: 9,
      defaultView: null,
      addEventListener() {},
      removeEventListener() {},
    };
    const container = {
      nodeType: 1,
      tagName: "DIV",
      nodeName: "DIV",
      ownerDocument,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      textContent: "",
      appendChild() {},
      removeChild() {},
      insertBefore() {},
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLElement;

    const defaults = createDefaultBuiltinInstances();
    const claude = defaults.claude;
    const codex = defaults.codex;
    if (!claude || !codex) {
      throw new Error("expected default claude and codex instances");
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtimeStatusKey = usageQueryKey({ kind: "runtime-status" });
    queryClient.setQueryData(runtimeStatusKey, []);
    const invalidateSpy = spyOn(queryClient, "invalidateQueries");
    const refreshCalls: string[] = [];

    const okStatus = (version: string): ProviderStatus => ({
      status: "available",
      version,
      executablePath: "/usr/bin/cli",
      auth: { status: "authenticated", label: "Account", account: null },
    });

    const latest: {
      current: ReturnType<typeof useProviderInstances> | null;
    } = { current: null };

    const originalActEnv = (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    let reactRoot: Root | null = null;

    try {
      resetAppStateForTests();
      useSettingsStore.setState({
        hydrated: true,
        settings: {
          ...DEFAULT_DESKTOP_SETTINGS,
          providerInstances: { claude, codex },
          defaultProviderInstanceId: "claude",
        },
      });
      installTestTransports({
        agent: {
          listProviders: async () => [],
          probeProviderInstance: async (instanceId, options) => {
            if (options?.refreshQuota) {
              refreshCalls.push(instanceId);
              if (instanceId === "claude") {
                throw createCommandFailure(
                  "connection_unavailable",
                  "Claude probe rejected",
                );
              }
              return okStatus("2.0.0");
            }
            return okStatus("1.0.0");
          },
        },
      });

      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
      Object.defineProperty(globalThis, "document", {
        value: ownerDocument,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "window", {
        value: {
          event: undefined,
          HTMLIFrameElement: class {},
          addEventListener() {},
          removeEventListener() {},
          document: ownerDocument,
        },
        configurable: true,
        writable: true,
      });

      reactRoot = createRoot(container);
      await act(async () => {
        reactRoot?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(ProviderInstancesHarness, {
              onValue: (value) => {
                latest.current = value;
              },
            }),
          ),
        );
      });

      expect(queryClient.getQueryState(runtimeStatusKey)?.isInvalidated).toBe(
        false,
      );

      const recheckAll = latest.current?.recheckAll;
      if (!recheckAll) {
        throw new Error("expected useProviderInstances recheckAll callback");
      }
      await act(async () => {
        await expect(recheckAll()).resolves.toBeUndefined();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect([...refreshCalls].sort()).toEqual(["claude", "codex"]);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: runtimeStatusKey,
      });
      expect(queryClient.getQueryState(runtimeStatusKey)?.isInvalidated).toBe(
        true,
      );
      expect(
        latest.current?.instances.find((entry) => entry.instance.id === "codex")
          ?.readiness.version,
      ).toBe("2.0.0");
    } finally {
      invalidateSpy.mockRestore();
      try {
        if (reactRoot) {
          await act(async () => {
            reactRoot?.unmount();
          });
        }
      } finally {
        queryClient.clear();
        resetAppStateForTests();
        if (originalWindow === undefined) {
          Reflect.deleteProperty(globalThis, "window");
        } else {
          Object.defineProperty(globalThis, "window", {
            value: originalWindow,
            configurable: true,
            writable: true,
          });
        }
        if (originalDocument === undefined) {
          Reflect.deleteProperty(globalThis, "document");
        } else {
          Object.defineProperty(globalThis, "document", {
            value: originalDocument,
            configurable: true,
            writable: true,
          });
        }
        (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
          originalActEnv;
      }
    }
  });
});

function ProviderInstancesHarness({
  onValue,
}: {
  onValue: (value: ReturnType<typeof useProviderInstances>) => void;
}) {
  onValue(useProviderInstances());
  return null;
}
