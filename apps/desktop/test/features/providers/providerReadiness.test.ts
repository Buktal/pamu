/**
 * Unit tests for multi-instance provider readiness, catalog grouping/labeling,
 * structured diagnostics (Claude 3-part, OpenCode 1.x, Pi launchArgs),
 * onboarding/active-instance resolution, and honest Capability Matrix derivation.
 */
import { describe, expect, test } from "bun:test";
import type {
  ProviderCapabilities,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import {
  BUILTIN_PROVIDER_IDS,
  createDefaultProviderConfig,
  groupProviderInstances,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveInstanceSwitcherLabel,
} from "@/features/providers/providerDescriptorUi";
import {
  buildCapabilityMatrix,
  DEFAULT_PROVIDER_CAPABILITIES,
} from "@/features/providers/status/providerCapabilitiesModel";
import {
  deriveProviderReadiness,
  hasAnyWorkbenchReadyInstance,
  type InstanceReadinessMap,
  isInitialOnboardingProbing,
  normalizePathInput,
  resolveActiveInstanceId,
  shouldShowFirstLaunchOnboarding,
} from "@/features/providers/status/providerReadiness";
import { createDefaultBuiltinInstances } from "@/state/desktopSettingsModel";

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
        reason: "Claude SDK 需要 Node.js 24+",
        diagnostics: [
          {
            code: "claude_node_too_old",
            severity: "error",
            summary: "Node v20.11.0 < 24",
          },
          {
            code: "claude_bridge_ok",
            severity: "info",
            summary: "Bundled SDK bridge ready",
          },
          {
            code: "claude_cli_ok",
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
        reason: "Claude SDK 需要 Node.js 24 或更新的版本",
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
    expect(PROVIDER_ACCENT_COLORS).toHaveLength(8);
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
    };

    const grouped = groupProviderInstances([
      acpAgent,
      workClaude,
      ...DEFAULT_INSTANCES,
    ]);
    expect(grouped.builtin.map((item) => item.id)).toEqual([
      "claude",
      "claude-work",
      "codex",
      "antigravity",
      "opencode",
      "pi",
    ]);
    expect(grouped.acp.map((item) => item.id)).toEqual(["acp-deepseek"]);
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

describe("honest Capability Matrix derivation", () => {
  test("reflects verified built-in capabilities accurately (Claude PDF, Pi no hot-switch permission/subagentCancel, Antigravity question without subagents)", () => {
    const claudeMatrix = buildCapabilityMatrix({ providerKind: "claude" });
    expect(claudeMatrix.awaitingAcpNegotiation).toBe(false);
    expect(claudeMatrix.items.find((i) => i.key === "pdfInline")?.state).toBe(
      "supported",
    );
    expect(
      claudeMatrix.items.find((i) => i.key === "subagentCancel")?.state,
    ).toBe("supported");

    const piMatrix = buildCapabilityMatrix({ providerKind: "pi" });
    expect(
      piMatrix.items.find((i) => i.key === "hotSwitchPermission")?.state,
    ).toBe("unsupported");
    expect(piMatrix.items.find((i) => i.key === "hotSwitchModel")?.state).toBe(
      "supported",
    );
    expect(piMatrix.items.find((i) => i.key === "subagentCancel")?.state).toBe(
      "unsupported",
    );

    const agyMatrix = buildCapabilityMatrix({ providerKind: "antigravity" });
    expect(agyMatrix.items.find((i) => i.key === "question")?.state).toBe(
      "supported",
    );
    expect(agyMatrix.items.find((i) => i.key === "subagents")?.state).toBe(
      "unsupported",
    );
  });

  test("marks un-negotiated generic ACP dynamic capabilities as negotiated-pending and upgrades them once negotiated", () => {
    const baseline = buildCapabilityMatrix({ providerKind: "acp" });
    expect(baseline.awaitingAcpNegotiation).toBe(true);
    expect(baseline.items.find((i) => i.key === "textStreaming")?.state).toBe(
      "supported",
    );
    expect(baseline.items.find((i) => i.key === "resume")?.state).toBe(
      "negotiated-pending",
    );
    expect(baseline.items.find((i) => i.key === "modelCatalog")?.state).toBe(
      "negotiated-pending",
    );

    const negotiated = buildCapabilityMatrix({
      providerKind: "acp",
      negotiated: {
        ...DEFAULT_PROVIDER_CAPABILITIES.acp,
        resume: true,
        modelCatalog: true,
        slashCommands: false,
      },
    });
    expect(negotiated.awaitingAcpNegotiation).toBe(false);
    expect(negotiated.items.find((i) => i.key === "resume")?.state).toBe(
      "supported",
    );
    expect(negotiated.items.find((i) => i.key === "slashCommands")?.state).toBe(
      "unsupported",
    );
  });
});
