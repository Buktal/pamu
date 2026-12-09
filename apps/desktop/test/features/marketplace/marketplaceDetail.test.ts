/**
 * Acceptance tests for Agent Marketplace detail workbench:
 * - Single-agent detail workbench (`MarketplaceDetailView`): version comparison, active path,
 *   source badge, multi-location conflict paths & `shadowedAfterUpgrade` highlight, controlled
 *   `https://` external links, embedded `ProviderDetailSection`, and strict separation between
 *   "Remove from Pamu" and top-right `⋯` → "Uninstall local CLI".
 * - Transparent pre-execution confirmation dialog (`MarketplaceActionConfirmBody`): exact command,
 *   environment note, `node`/`npm`/`uv` prerequisite gating, streaming 64 KiB bounded logs & Cancel,
 *   pure `binary` website guidance + refresh, read-only manual upgrade/uninstall guidance, and
 *   secondary uninstall confirmation guaranteeing preserved user config.
 * - Post-install auto-instance creation & 64-instance cap guidance + in-place auth prompt.
 * - ACP 3-way standard authentication (`agent`, `terminal` integrated terminal handoff, `env_var`
 *   zero-echo secret persistence preserving existing env vars).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type AcpAuthMethodInfo,
  type InstallExecutionPreview,
  type InstallTaskSummary,
  MAX_PROVIDER_INSTANCES,
  type MarketplaceAgentEntry,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  AcpAuthMethodsPanel,
  appendBoundedInstallerLog,
  buildEnvVarSecretUpdateInput,
  canConfirmMarketplacePreview,
  MarketplaceActionConfirmBody,
  MarketplaceDetailView,
  runAgentAuthFlow,
  runTerminalAuthHandoff,
} from "@/features/marketplace";
import {
  DEFAULT_DRIVER_CAPABILITIES,
  PROVIDER_DRIVER_CATALOG,
  type ProviderInstanceState,
} from "@/features/providers";
import i18n from "@/i18n";

// Renders a React element with i18next, React Query, and Tooltip providers for deterministic SSR checks.
function renderMarkup(element: ReactElement): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TooltipProvider, null, element),
      ),
    ),
  );
}

// Builds a synthetic MarketplaceAgentEntry for detail and dialog tests.
function makeEntry(
  overrides: Partial<MarketplaceAgentEntry> = {},
): MarketplaceAgentEntry {
  return {
    id: "goose",
    origin: "acp_registry",
    driver: "acp",
    name: "Goose Agent",
    description: "Open-source ACP coding agent.",
    authors: ["Block"],
    license: "Apache-2.0",
    website: "https://block.github.io/goose",
    repository: "https://github.com/block/goose",
    icon: null,
    preferredDistribution: "npx",
    distribution: {
      npx: { package: "@block/goose-acp", version: "1.5.0", args: [], env: {} },
      uvx: null,
      binary: null,
    },
    versionState: "update_available",
    localVersion: "1.4.0",
    latestVersion: "1.5.0",
    binaryPath: "/usr/local/bin/goose",
    resolvedPath: "/usr/local/bin/goose",
    source: "npm_global",
    recommendedAction: "upgrade",
    canUninstallAutomatically: true,
    conflicts: {
      hasConflict: true,
      shadowedAfterUpgrade: true,
      truncated: false,
      locations: [
        {
          path: "/opt/old/bin/goose",
          resolvedPath: "/opt/old/bin/goose",
          source: "manual_external",
          isPathDefault: true,
        },
        {
          path: "/usr/local/bin/goose",
          resolvedPath: "/usr/local/bin/goose",
          source: "npm_global",
          isPathDefault: false,
        },
      ],
    },
    brokenReason: null,
    configuredInstanceIds: ["acp-goose"],
    ...overrides,
  };
}

// Builds a synthetic ACP ProviderInstanceState fixture with customizable auth status and auth methods.
function makeAcpInstanceState(params?: {
  authStatus?: "authenticated" | "unauthenticated" | "unknown";
  authMethods?: AcpAuthMethodInfo[];
  cliAvailable?: boolean;
}): ProviderInstanceState {
  const authStatus = params?.authStatus ?? "unauthenticated";
  const cliAvailable = params?.cliAvailable ?? true;
  const instance: ProviderInstanceConfig = {
    id: "acp-goose",
    driver: "acp",
    displayName: "Goose Agent",
    accentColor: "slate",
    enabled: true,
    builtinDefault: false,
    environment: [
      { name: "EXISTING_FLAG", sensitive: false, value: "1", secretRef: null },
      {
        name: "OLD_SECRET",
        sensitive: true,
        value: null,
        secretRef: "sec_old_123",
      },
    ],
    config: {
      driver: "acp",
      source: "registry",
      agentId: "goose",
      commandPath: "/usr/local/bin/goose",
      commandArgs: [],
      authMethodId: null,
      distribution: "npx",
      customModels: [],
    },
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
  };

  return {
    instance,
    meta: PROVIDER_DRIVER_CATALOG.acp,
    configuredPath: "/usr/local/bin/goose",
    readiness: {
      kind: !cliAvailable
        ? "cli-missing"
        : authStatus === "authenticated"
          ? "ready"
          : authStatus === "unauthenticated"
            ? "unauthenticated"
            : "auth-unknown",
      cliAvailable,
      canEnterWorkbench: cliAvailable && authStatus !== "unauthenticated",
      version: cliAvailable ? "1.4.0" : null,
      executablePath: cliAvailable ? "/usr/local/bin/goose" : null,
      auth: cliAvailable
        ? { status: authStatus, label: null, account: null, detail: null }
        : null,
      errorReason: null,
      diagnostics: [],
      negotiatedCapabilities: null,
      authMethods: params?.authMethods ?? [],
    },
    capabilities: DEFAULT_DRIVER_CAPABILITIES.acp,
    capabilitiesNegotiated: false,
    isProbing: false,
    isDefault: false,
  };
}

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("MarketplaceDetailView — metadata, conflicts, external links, embedded instances & remove vs uninstall separation", () => {
  test("renders version comparison, active path, shadowed conflicts, HTTPS links, embedded ProviderDetailSection, and separated remove/uninstall triggers", () => {
    const entry = makeEntry();
    const acpInstance = makeAcpInstanceState({
      authStatus: "unauthenticated",
      authMethods: [
        {
          id: "oauth",
          name: "Goose OAuth",
          description: "Authenticate via ACP agent protocol",
          kind: "agent",
          envVarName: null,
          commandHint: null,
        },
      ],
    });

    const html = renderMarkup(
      createElement(MarketplaceDetailView, {
        entry,
        allInstances: [acpInstance],
        atInstanceLimit: false,
        hostActionsAvailable: true,
        busy: false,
        postInstallOutcome: {
          kind: "auto_created",
          agentName: entry.name,
          instanceId: acpInstance.instance.id,
        },
        onBackToStore: () => {},
        onOpenManage: () => {},
        onRefreshAgent: () => {},
        onTriggerCliAction: () => {},
        onAddToPamu: () => {},
        onCloneInstance: () => {},
        onRequestRemoveInstance: () => {},
        onRecheckInstance: async () => {},
        onUpdateInstance: async () => null,
        onToggleInstanceEnabled: async () => null,
        onSetDefaultInstance: async () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
        onOpenDocs: async () => {},
      }),
    );

    // Controlled HTTPS website & repository links rendered
    expect(html).toContain('data-testid="marketplace-detail-website-link"');
    expect(html).toContain('data-testid="marketplace-detail-repo-link"');

    // Version comparison, active path, source badge, and shadowed conflict highlight
    expect(html).toContain("本机 v1.4.0 · 最新 v1.5.0");
    expect(html).toContain("/usr/local/bin/goose");
    expect(html).toContain("npm 全局安装");
    expect(html).toContain(
      'data-testid="marketplace-detail-conflicts" data-shadowed="true"',
    );
    expect(html).toContain('data-testid="marketplace-detail-shadowed-warning"');
    expect(html).toContain("/opt/old/bin/goose");

    // Post-install auto-created notice + in-place auth hint
    expect(html).toContain(
      "安装完成，已自动为「Goose Agent」创建默认实例并启用。",
    );
    expect(html).toContain(
      "CLI 已安装就绪，请在下方认证区完成登录或凭据配置后即可开始对话。",
    );

    // Strict separation: instance-level "Remove from Pamu" + secondary `⋯` menu for local CLI uninstall
    expect(html).toContain('data-testid="marketplace-detail-remove-instance"');
    expect(html).toContain("从 Pamu 移除实例");
    expect(html).toContain('data-testid="marketplace-detail-more-menu"');

    // Embedded ACP auth panel and ProviderDetailSection
    expect(html).toContain('data-testid="acp-auth-panel-acp-goose"');
    expect(html).toContain('data-testid="provider-detail-section"');
  });

  test("omits non-HTTPS external links and shows explicit 64-instance limit notice when cap is reached", () => {
    const entry = makeEntry({
      website: "javascript:alert(1)",
      repository: "http://insecure.example.com/repo",
    });

    const html = renderMarkup(
      createElement(MarketplaceDetailView, {
        entry,
        allInstances: [],
        atInstanceLimit: true,
        hostActionsAvailable: true,
        busy: false,
        postInstallOutcome: {
          kind: "limit_reached",
          agentName: entry.name,
          maxInstances: MAX_PROVIDER_INSTANCES,
        },
        onBackToStore: () => {},
        onOpenManage: () => {},
        onRefreshAgent: () => {},
        onTriggerCliAction: () => {},
        onAddToPamu: () => {},
        onCloneInstance: () => {},
        onRequestRemoveInstance: () => {},
        onRecheckInstance: async () => {},
        onUpdateInstance: async () => null,
        onToggleInstanceEnabled: async () => null,
        onSetDefaultInstance: async () => {},
        onBrowseExecutable: async () => null,
        onBrowseDirectory: async () => null,
        onOpenDocs: async () => {},
      }),
    );

    expect(html).not.toContain('data-testid="marketplace-detail-website-link"');
    expect(html).not.toContain('data-testid="marketplace-detail-repo-link"');
    expect(html).toContain(
      `已达到最大实例数量上限（${MAX_PROVIDER_INSTANCES} 个）`,
    );
  });
});

describe("MarketplaceActionConfirmBody — transparent preview, prereq gating, streaming logs, binary & manual guidance, safe uninstall", () => {
  test("disables confirm button when node/npm/uv prerequisite is missing and enables when all pass", () => {
    const entry = makeEntry();
    const missingPreview: InstallExecutionPreview = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "install",
      canExecute: true,
      commandPreview: "npm install -g @block/goose-acp",
      channelLabel: "npm global",
      environmentNote: "Installs into your system global npm environment.",
      prerequisites: [
        {
          tool: "node",
          available: true,
          version: "v22.14.0",
          minVersion: "18+",
          detail: null,
        },
        {
          tool: "npm",
          available: false,
          version: null,
          minVersion: "9+",
          detail: "npm was not found on PATH",
        },
      ],
      websiteUrl: null,
      manualGuidance: null,
    };

    expect(canConfirmMarketplacePreview(missingPreview)).toBe(false);
    const missingHtml = renderMarkup(
      createElement(MarketplaceActionConfirmBody, {
        entry,
        action: "install",
        loadingPreview: false,
        preview: missingPreview,
        previewError: null,
        submitting: false,
        submitError: null,
        task: null,
        logLines: [],
        logTruncated: false,
        postUpgradeConflict: null,
        onConfirm: () => {},
        onCancelTask: () => {},
        onRefreshAfterWebsite: () => {},
        onClose: () => {},
      }),
    );
    expect(missingHtml).toContain("npm install -g @block/goose-acp");
    expect(missingHtml).toContain(
      'data-testid="marketplace-prereq-npm" data-available="false"',
    );
    expect(missingHtml).toContain(
      'data-testid="marketplace-prereq-missing-hint"',
    );
    expect(missingHtml).toMatch(
      /disabled=""[^>]*data-testid="marketplace-confirm-action-button"/,
    );

    const readyPreview: InstallExecutionPreview = {
      ...missingPreview,
      prerequisites: missingPreview.prerequisites.map((p) => ({
        ...p,
        available: true,
      })),
    };
    expect(canConfirmMarketplacePreview(readyPreview)).toBe(true);
  });

  test("renders pure binary website guidance + refresh button and read-only manual upgrade guidance without confirm button", () => {
    const entry = makeEntry({ recommendedAction: "website_only" });
    const websitePreview: InstallExecutionPreview = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "install",
      canExecute: false,
      commandPreview: null,
      channelLabel: "Official Website",
      environmentNote: "Download the official installer for your platform.",
      prerequisites: [],
      websiteUrl: "https://block.github.io/goose",
      manualGuidance: null,
    };

    const websiteHtml = renderMarkup(
      createElement(MarketplaceActionConfirmBody, {
        entry,
        action: "install",
        loadingPreview: false,
        preview: websitePreview,
        previewError: null,
        submitting: false,
        submitError: null,
        task: null,
        logLines: [],
        logTruncated: false,
        postUpgradeConflict: null,
        onConfirm: () => {},
        onCancelTask: () => {},
        onRefreshAfterWebsite: () => {},
        onClose: () => {},
      }),
    );
    expect(websiteHtml).toContain('data-testid="marketplace-website-guidance"');
    expect(websiteHtml).toContain(
      'data-testid="marketplace-open-website-button"',
    );
    expect(websiteHtml).toContain(
      'data-testid="marketplace-refresh-after-website-button"',
    );
    expect(websiteHtml).not.toContain(
      'data-testid="marketplace-confirm-action-button"',
    );

    const manualUpgradePreview: InstallExecutionPreview = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "upgrade",
      canExecute: false,
      commandPreview: null,
      channelLabel: "Scoop",
      environmentNote: "Managed by external package manager.",
      prerequisites: [],
      websiteUrl: null,
      manualGuidance: {
        manager: "Scoop",
        command: "scoop update goose",
        reason: "Managed by Scoop; update via Scoop to avoid PATH conflicts.",
      },
    };
    const manualHtml = renderMarkup(
      createElement(MarketplaceActionConfirmBody, {
        entry,
        action: "upgrade",
        loadingPreview: false,
        preview: manualUpgradePreview,
        previewError: null,
        submitting: false,
        submitError: null,
        task: null,
        logLines: [],
        logTruncated: false,
        postUpgradeConflict: null,
        onConfirm: () => {},
        onCancelTask: () => {},
        onRefreshAfterWebsite: () => {},
        onClose: () => {},
      }),
    );
    expect(manualHtml).toContain('data-testid="marketplace-manual-guidance"');
    expect(manualHtml).toContain("scoop update goose");
    expect(manualHtml).not.toContain(
      'data-testid="marketplace-confirm-action-button"',
    );
  });

  test("renders destructive secondary uninstall confirmation guaranteeing preserved user config and read-only manual uninstall fallback", () => {
    const entry = makeEntry();
    const autoUninstallPreview: InstallExecutionPreview = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "uninstall",
      canExecute: true,
      commandPreview: "npm uninstall -g @block/goose-acp",
      channelLabel: "npm global",
      environmentNote: "Preserves personal configuration and login cache.",
      prerequisites: [],
      websiteUrl: null,
      manualGuidance: null,
    };

    const autoHtml = renderMarkup(
      createElement(MarketplaceActionConfirmBody, {
        entry,
        action: "uninstall",
        loadingPreview: false,
        preview: autoUninstallPreview,
        previewError: null,
        submitting: false,
        submitError: null,
        task: null,
        logLines: [],
        logTruncated: false,
        postUpgradeConflict: null,
        onConfirm: () => {},
        onCancelTask: () => {},
        onRefreshAfterWebsite: () => {},
        onClose: () => {},
      }),
    );
    expect(autoHtml).toContain("npm uninstall -g @block/goose-acp");
    expect(autoHtml).toContain(
      "此操作将从系统环境移除本机 CLI，但会保留你的个人配置文件、登录缓存与 Pamu 历史会话。",
    );
    expect(autoHtml).toContain("确认卸载本机 CLI");

    const manualUninstallPreview: InstallExecutionPreview = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "uninstall",
      canExecute: false,
      commandPreview: null,
      channelLabel: "Manual",
      environmentNote: "Installed manually outside supported package managers.",
      prerequisites: [],
      websiteUrl: null,
      manualGuidance: {
        manager: "Manual",
        command: "rm /opt/bin/goose",
        reason:
          "Cannot uninstall automatically without risking unrelated files.",
      },
    };
    const manualHtml = renderMarkup(
      createElement(MarketplaceActionConfirmBody, {
        entry,
        action: "uninstall",
        loadingPreview: false,
        preview: manualUninstallPreview,
        previewError: null,
        submitting: false,
        submitError: null,
        task: null,
        logLines: [],
        logTruncated: false,
        postUpgradeConflict: null,
        onConfirm: () => {},
        onCancelTask: () => {},
        onRefreshAfterWebsite: () => {},
        onClose: () => {},
      }),
    );
    expect(manualHtml).toContain("手动卸载指引：Goose Agent");
    expect(manualHtml).toContain("rm /opt/bin/goose");
    expect(manualHtml).not.toContain(
      'data-testid="marketplace-confirm-action-button"',
    );
  });

  test("renders live streaming execution logs, bounded 200-line truncation, Cancel button, and post-upgrade conflict warning", () => {
    let lines: string[] = [];
    let truncated = false;
    for (let i = 0; i < 205; i += 1) {
      const next = appendBoundedInstallerLog(lines, truncated, `line-${i}`);
      lines = next.logLines;
      truncated = next.logTruncated;
    }
    expect(lines).toHaveLength(200);
    expect(truncated).toBe(true);
    expect(lines[0]).toBe("line-5");
    expect(lines[199]).toBe("line-204");

    const activeTask: InstallTaskSummary = {
      taskId: "task-42",
      driver: "acp",
      targetId: "goose",
      instanceId: "acp-goose",
      action: "upgrade",
      stage: "running",
      lastMessage: "added 12 packages",
      error: null,
      manualFallback: null,
      startedAtMs: 1_000,
      updatedAtMs: 2_000,
    };

    const html = renderMarkup(
      createElement(MarketplaceActionConfirmBody, {
        entry: makeEntry(),
        action: "upgrade",
        loadingPreview: false,
        preview: null,
        previewError: null,
        submitting: false,
        submitError: null,
        task: activeTask,
        logLines: ["downloading @block/goose-acp", "added 12 packages"],
        logTruncated: true,
        postUpgradeConflict: {
          hasConflict: true,
          shadowedAfterUpgrade: true,
          truncated: false,
          locations: [
            {
              path: "/opt/old/goose",
              resolvedPath: "/opt/old/goose",
              source: "manual_external",
              isPathDefault: true,
            },
            {
              path: "/usr/local/bin/goose",
              resolvedPath: "/usr/local/bin/goose",
              source: "npm_global",
              isPathDefault: false,
            },
          ],
        },
        onConfirm: () => {},
        onCancelTask: () => {},
        onRefreshAfterWebsite: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain(
      'data-testid="marketplace-execution-panel" data-stage="running"',
    );
    expect(html).toContain("downloading @block/goose-acp");
    expect(html).toContain("日志已达到 64 KiB 滚动上界");
    expect(html).toContain('data-testid="marketplace-cancel-task-button"');
    expect(html).toContain("升级后仍被其他路径遮蔽");
  });
});

describe("AcpAuthMethodsPanel — decoupled CLI vs auth status and 3-way auth flows (agent / terminal / env_var)", () => {
  test("renders decoupled CLI-ready and sign-in-required badges alongside agent, terminal, and zero-echo env_var cards", () => {
    const methods: AcpAuthMethodInfo[] = [
      {
        id: "agent-oauth",
        name: "Browser OAuth",
        description: "Sign in directly through ACP authenticate()",
        kind: "agent",
        envVarName: null,
        commandHint: null,
      },
      {
        id: "terminal-login",
        name: "CLI Login",
        description: "Run interactive login inside Pamu integrated terminal",
        kind: "terminal",
        envVarName: null,
        commandHint: "goose auth login",
      },
      {
        id: "api-key",
        name: "API Key",
        description: "Authenticate using an environment variable",
        kind: "env_var",
        envVarName: "GOOSE_API_KEY",
        commandHint: null,
      },
    ];

    const instanceState = makeAcpInstanceState({
      authStatus: "unauthenticated",
      authMethods: methods,
    });

    const html = renderMarkup(
      createElement(AcpAuthMethodsPanel, {
        instanceState,
        onUpdateInstance: async () => null,
        onRecheck: async () => {},
      }),
    );

    expect(html).toContain(
      'data-testid="acp-auth-panel-acp-goose" data-cli-ready="true" data-auth-status="unauthenticated"',
    );
    expect(html).toContain("CLI 已安装可用");
    expect(html).toContain("尚未完成认证登录");

    // All 3 auth methods rendered with proper kinds and zero-echo password input for env_var
    expect(html).toContain(
      'data-testid="acp-auth-method-agent-oauth" data-auth-kind="agent"',
    );
    expect(html).toContain(
      'data-testid="acp-auth-method-terminal-login" data-auth-kind="terminal"',
    );
    expect(html).toContain(
      'data-testid="acp-auth-method-api-key" data-auth-kind="env_var"',
    );
    expect(html).toContain("GOOSE_API_KEY");
    expect(html).toMatch(
      /type="password"[^>]*data-testid="acp-auth-env-input-api-key"/,
    );
    expect(html).toContain(
      'data-testid="acp-auth-terminal-refresh-terminal-login"',
    );
  });

  test("executes agent auth, terminal integrated-drawer handoff, and zero-echo env_var secret persistence", async () => {
    const events: string[] = [];

    // 1. `agent` auth flow invokes authenticate then immediately re-probes instance
    const authRes = await runAgentAuthFlow({
      instanceId: "acp-goose",
      methodId: "agent-oauth",
      authenticate: async (req) => {
        events.push(`auth:${req.instanceId}:${req.methodId}`);
        return {
          instanceId: req.instanceId,
          auth: {
            status: "authenticated",
            label: "OAuth",
            account: "dev@example.com",
            detail: null,
          },
        };
      },
      recheck: async (id) => {
        events.push(`recheck:${id}`);
      },
    });
    expect(authRes.auth.status).toBe("authenticated");
    expect(events).toEqual(["auth:acp-goose:agent-oauth", "recheck:acp-goose"]);

    // 2. `terminal` auth flow hands off prepared command into Pamu's integrated terminal drawer
    const termEvents: string[] = [];
    const launched = await runTerminalAuthHandoff({
      instanceId: "acp-goose",
      methodId: "terminal-login",
      terminalRoot: {
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: "ws-1",
        workspaceName: "pamu",
      },
      prepareTerminalAuth: async (req) => {
        termEvents.push(`prepare:${req.instanceId}:${req.methodId}`);
        return {
          instanceId: req.instanceId,
          methodId: req.methodId,
          command: "goose",
          args: ["auth", "login"],
          displayCommand: "goose auth login",
        };
      },
      createTerminalTab: async (target) => {
        termEvents.push(`createTab:${target.workspaceId}`);
        return { terminalId: "term-9" };
      },
      openTerminalDrawer: () => {
        termEvents.push("openDrawer");
      },
      sendTerminalInput: async ({ terminalId, data }) => {
        termEvents.push(`write:${terminalId}:${data.trim()}`);
      },
    });
    expect(launched.launched).toBe(true);
    expect(termEvents).toEqual([
      "prepare:acp-goose:terminal-login",
      "createTab:ws-1",
      "openDrawer",
      "write:term-9:goose auth login",
    ]);

    // Unbound workspace falls back cleanly without crashing
    const fallback = await runTerminalAuthHandoff({
      instanceId: "acp-goose",
      methodId: "terminal-login",
      terminalRoot: null,
      prepareTerminalAuth: async () => ({
        instanceId: "acp-goose",
        methodId: "terminal-login",
        command: "goose",
        args: ["auth", "login"],
        displayCommand: "goose auth login",
      }),
      createTerminalTab: async () => null,
      openTerminalDrawer: () => {},
      sendTerminalInput: async () => {},
    });
    expect(fallback.launched).toBe(false);
    expect(fallback.command.displayCommand).toBe("goose auth login");

    // 3. `env_var` zero-echo update persists new secret via SecretFieldPatch while preserving existing vars
    const instance = makeAcpInstanceState().instance;
    const patch = buildEnvVarSecretUpdateInput(
      instance,
      "GOOSE_API_KEY",
      "sk-test-secret-value-999",
    );
    expect(patch.id).toBe("acp-goose");
    expect(patch.environment).toEqual([
      { name: "EXISTING_FLAG", sensitive: false, value: "1" },
      { name: "OLD_SECRET", sensitive: true, secret: { action: "keep" } },
      {
        name: "GOOSE_API_KEY",
        sensitive: true,
        secret: { action: "set", value: "sk-test-secret-value-999" },
      },
    ]);
  });
});
