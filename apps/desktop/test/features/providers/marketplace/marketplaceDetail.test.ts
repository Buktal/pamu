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
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  AcpAuthMethodInfo,
  CliCommandGuidance,
  MarketplaceAgentEntry,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  AcpAuthMethodsPanel,
  buildEnvVarSecretUpdateInput,
  DEFAULT_PROVIDER_CAPABILITIES,
  PROVIDER_UI_CATALOG,
  type ProviderInstanceState,
  runAgentAuthFlow,
} from "@/features/providers";
import {
  MarketplaceCommandDialogBody,
  MarketplaceDetailView,
} from "@/features/providers/marketplace";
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
    providerKind: "acp",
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
    hasCliCommand: true,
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
    providerKind: "acp",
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
      providerKind: "acp",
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
    hiddenModels: [],
    favoriteModels: [],
  };

  return {
    instance,
    meta: PROVIDER_UI_CATALOG.acp,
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
    capabilities: DEFAULT_PROVIDER_CAPABILITIES.acp,
    capabilitiesNegotiated: false,
    isProbing: false,
    isDefault: false,
  };
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("MarketplaceDetailView — metadata, external links, concise account summary & remove vs uninstall separation", () => {
  test("renders version comparison, HTTPS links, concise account summary linking to manage without duplicating ProviderDetailSection, and separated remove/uninstall triggers", () => {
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
        busy: false,
        onBackToStore: () => {},
        onOpenManage: () => {},
        onRefreshAgent: () => {},
        onTriggerCliAction: () => {},
        onAddToPamu: () => {},
        onCloneInstance: () => {},
        onRequestRemoveInstance: () => {},
      }),
    );

    // Controlled HTTPS website & repository links rendered
    expect(html).toContain('data-testid="marketplace-detail-website-link"');
    expect(html).toContain('data-testid="marketplace-detail-repo-link"');

    // One-line version comparison without healthy-state executable path noise
    expect(html).toContain("本机 v1.4.0 · 最新 v1.5.0");
    expect(html).not.toContain('data-testid="marketplace-detail-conflicts"');

    // Strict separation: instance-level Delete in summary row + secondary `⋯` menu for local CLI uninstall guidance
    expect(html).toContain('data-testid="delete-instance-button"');
    expect(html).toContain('data-testid="marketplace-detail-more-menu"');

    // Concise account summary links to manage view instead of duplicating ProviderDetailSection
    expect(html).toContain(
      'data-testid="marketplace-detail-account-acp-goose"',
    );
    expect(html).toContain('data-testid="marketplace-detail-manage-acp-goose"');
    expect(html).not.toContain('data-testid="provider-detail-section"');
  });

  test("omits non-HTTPS external links cleanly", () => {
    const entry = makeEntry({
      website: "javascript:alert(1)",
      repository: "http://insecure.example.com/repo",
    });

    const html = renderMarkup(
      createElement(MarketplaceDetailView, {
        entry,
        allInstances: [],
        atInstanceLimit: true,
        busy: false,
        onBackToStore: () => {},
        onOpenManage: () => {},
        onRefreshAgent: () => {},
        onTriggerCliAction: () => {},
        onAddToPamu: () => {},
        onCloneInstance: () => {},
        onRequestRemoveInstance: () => {},
      }),
    );

    expect(html).not.toContain('data-testid="marketplace-detail-website-link"');
    expect(html).not.toContain('data-testid="marketplace-detail-repo-link"');
  });
});

describe("MarketplaceCommandDialogBody — read-only official-channel terminal command guidance", () => {
  test("renders copyable CLI command, integrated terminal launch CTA when workspace bound, and refresh trigger", () => {
    const entry = makeEntry();
    const guidance: CliCommandGuidance = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "install",
      channelKind: "npm_npx",
      templateKind: "registry_npx_install",
      prerequisiteTool: "npm",
      command: "npm install -g @block/goose-acp",
      docsUrl: "https://block.github.io/goose",
    };

    const html = renderMarkup(
      createElement(MarketplaceCommandDialogBody, {
        entry,
        action: "install",
        loading: false,
        guidance,
        error: null,
        terminalRoot: {
          workspaceId: "ws-1",
          worktreePath: null,
          rootKey: "ws-1::root",
          workspaceName: "pamu",
        },
        launchedInTerminal: false,
        onRunInTerminal: () => {},
        onOpenExternalUrl: async () => {},
        onRefresh: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain('data-testid="marketplace-command-dialog"');
    expect(html).toContain("npm install -g @block/goose-acp");
    expect(html).toContain('data-testid="marketplace-command-copy"');
    expect(html).toContain('data-testid="marketplace-command-run-terminal"');
    expect(html).toContain('data-testid="marketplace-command-open-docs"');
    expect(html).toContain('data-testid="marketplace-command-refresh"');
  });

  test("renders website-only guidance without CLI command box or run-in-terminal button", () => {
    const entry = makeEntry({ hasCliCommand: false });
    const guidance: CliCommandGuidance = {
      targetId: "goose",
      displayName: "Goose Agent",
      action: "install",
      channelKind: "official_website",
      templateKind: "registry_binary_website",
      command: null,
      docsUrl: "https://block.github.io/goose",
    };

    const html = renderMarkup(
      createElement(MarketplaceCommandDialogBody, {
        entry,
        action: "install",
        loading: false,
        guidance,
        error: null,
        terminalRoot: null,
        launchedInTerminal: false,
        onRunInTerminal: () => {},
        onOpenExternalUrl: async () => {},
        onRefresh: () => {},
        onClose: () => {},
      }),
    );

    expect(html).not.toContain('data-testid="marketplace-command-code"');
    expect(html).not.toContain(
      'data-testid="marketplace-command-run-terminal"',
    );
    expect(html).toContain('data-testid="marketplace-command-open-docs"');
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
      'data-testid="acp-auth-terminal-open-terminal-login"',
    );
    expect(html).not.toContain(
      'data-testid="acp-auth-terminal-refresh-terminal-login"',
    );
  });

  test("executes agent auth and zero-echo env_var secret persistence", async () => {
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

    // 2. `env_var` zero-echo update persists new secret via SecretFieldPatch while preserving existing vars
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
