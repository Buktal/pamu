/**
 * Behavior and rendering tests for External MCP UI:
 * Settings -> Extensions -> External MCP view (scope switching, 3-section grouping, user CRUD
 * with 3-state secret placeholders, provider-native read-only & OverridingNative badges,
 * Test Connection states, Failure Diagnostic popover, and native import.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ExternalMcpServerConfig,
  McpFailureDiagnostic,
  McpServerState,
  NativeMcpImportPreview,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  compileSecretFieldPatch,
  SecretKeyValueRowsEditor,
} from "@/components/secret-field";
import { Dialog } from "@/components/ui/dialog";
import {
  buildCreateExternalMcpInput,
  buildExternalMcpFormKey,
  buildNativeImportRequest,
  buildUpdateExternalMcpInput,
  createEmptyExternalMcpDraft,
  deriveNativeImportConflictContext,
  draftFromExternalMcpConfig,
  ExternalMcpFormDialogBody,
  ExternalMcpSectionBody,
  formatMcpServerSummary,
  groupMcpServers,
  McpFailureDiagnosticBody,
  McpToolsListPanel,
  NativeMcpImportDialogBody,
  parseMcpJsonSnippet,
  redactMcpDisplayUrl,
  runMcpBusyMutation,
  suggestUniqueNativeImportName,
  validateExternalMcpDraft,
} from "@/features/extensions";
import { formatBatchCreateOutcomeError } from "@/features/extensions/mcp/ExternalMcpJsonPasteFields";
import {
  MAX_MCP_JSON_PASTE_BYTES,
  MAX_MCP_JSON_PASTE_SERVERS,
  pruneCreatedMcpJsonEntries,
} from "@/features/extensions/mcp/paste";
import i18n from "@/i18n";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-1",
    name: "pamu-demo",
    path: "/repo/pamu-demo",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
];

const SAMPLE_DIAGNOSTIC: McpFailureDiagnostic = {
  kind: "missing_env_var",
  failedStage: "env_expansion",
  errorId: "MCP-AB12CD34",
  summary: "Missing required environment variable(s): GITHUB_TOKEN",
  missingEnvVars: ["GITHUB_TOKEN"],
  stderrTail: "fatal: token [REDACTED] rejected",
};

const SAMPLE_SERVERS: McpServerState[] = [
  {
    id: "user-gh",
    name: "github",
    source: "user_pamu",
    sourceLabel: "Pamu User",
    sourcePath: null,
    transportKind: "stdio",
    enabled: true,
    status: "connected",
    conflictState: "overriding_native",
    toolCount: 4,
    tools: [{ name: "search_issues", description: "Search issues" }],
    lastDiagnostic: null,
    oauthStatus: null,
    nativeImportPreview: null,
  },
  {
    id: "user-broken",
    name: "broken-remote",
    source: "user_pamu",
    sourceLabel: "Pamu User",
    sourcePath: null,
    transportKind: "streamable_http",
    enabled: true,
    status: "failed",
    conflictState: "none",
    toolCount: null,
    tools: [],
    lastDiagnostic: SAMPLE_DIAGNOSTIC,
    oauthStatus: null,
    nativeImportPreview: null,
  },
  {
    id: "workspace:repo-mcp",
    name: "repo-mcp",
    source: "workspace_declaration",
    sourceLabel: ".mcp.json",
    sourcePath: ".mcp.json",
    transportKind: "stdio",
    enabled: true,
    status: "disconnected",
    conflictState: "none",
    toolCount: null,
    tools: [],
    lastDiagnostic: null,
    oauthStatus: null,
    nativeImportPreview: null,
  },
  {
    id: "native:claude:github",
    name: "github",
    source: "provider_native",
    sourceLabel: "Claude (~/.claude.json)",
    sourcePath: "~/.claude.json",
    transportKind: "stdio",
    enabled: true,
    status: "disconnected",
    conflictState: "shadowed_by_pamu",
    toolCount: null,
    tools: [],
    lastDiagnostic: null,
    oauthStatus: null,
    nativeImportPreview: null,
  },
];

const SAMPLE_SNAPSHOT: WorkspaceExtensionsSnapshot = {
  workspaceId: "ws-1",
  executionRoot: "/repo/pamu-demo",
  isManagedWorktree: true,
  providerInstanceId: "claude",
  activeProvider: "claude",
  providerSupportsExternalMcp: true,
  rules: [],
  rulesTruncated: false,
  skills: [],
  skillsTruncated: false,
  mcpServers: SAMPLE_SERVERS,
  workspaceMcpTruncated: false,
  diagnostics: [],
  failedMcpCount: 1,
};

const NOOP = () => {};

function renderHtml(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

describe("Settings -> Extensions -> External MCP UI", () => {
  test("groups servers into user, workspace, and provider-native sections with attention-first sorting and search filtering", () => {
    const all = groupMcpServers(SAMPLE_SERVERS, "");
    expect(all.userPamu.map((s) => s.id)).toEqual(["user-broken", "user-gh"]);
    expect(all.workspaceDeclaration.map((s) => s.id)).toEqual([
      "workspace:repo-mcp",
    ]);
    expect(all.providerNative.map((s) => s.id)).toEqual([
      "native:claude:github",
    ]);

    const filtered = groupMcpServers(SAMPLE_SERVERS, "github");
    expect(filtered.userPamu.map((s) => s.id)).toEqual(["user-gh"]);
    expect(filtered.workspaceDeclaration).toHaveLength(0);
    expect(filtered.providerNative.map((s) => s.id)).toEqual([
      "native:claude:github",
    ]);
  });

  test("renders 3 sections, OverridingNative badge, probing state, and workspace MCP controls", () => {
    const html = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        snapshot: SAMPLE_SNAPSHOT,
        probingServerIds: new Set(["user-gh"]),
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );

    expect(html).toContain('data-testid="mcp-scope-selector"');
    const scopeTriggerTag =
      html.match(/<button[^>]*data-testid="mcp-scope-selector"[^>]*>/)?.[0] ??
      "";
    expect(scopeTriggerTag).toContain("rounded-lg");
    expect(scopeTriggerTag).toContain("border-input-border");
    expect(scopeTriggerTag).toContain("bg-input");
    expect(scopeTriggerTag).not.toContain("rounded-full");
    expect(html).not.toContain('data-testid="mcp-total-count"');
    expect(html).toContain("pamu-demo");
    const headerHtml = html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(headerHtml).not.toContain('data-testid="mcp-add-server-btn"');
    const addBtnTag =
      html.match(/<button[^>]*data-testid="mcp-add-server-btn"[^>]*>/)?.[0] ??
      "";
    expect(addBtnTag).toContain('data-variant="outline"');
    expect(html).toContain('data-testid="mcp-refresh-btn"');
    const userSectionTag =
      html.match(/<div[^>]*data-testid="mcp-user-section"[^>]*>/)?.[0] ?? "";
    expect(userSectionTag).toContain("bg-card");
    expect(userSectionTag).toContain("border-border");
    const workspaceSectionTag =
      html.match(/<div[^>]*data-testid="mcp-workspace-section"[^>]*>/)?.[0] ??
      "";
    expect(workspaceSectionTag).toContain("bg-card");
    expect(workspaceSectionTag).toContain("border-border");
    const nativeSectionTag =
      html.match(/<div[^>]*data-testid="mcp-native-section"[^>]*>/)?.[0] ?? "";
    expect(nativeSectionTag).toContain("bg-card");
    expect(nativeSectionTag).toContain("border-border");
    expect(html).not.toContain('data-testid="external-mcp-unsupported-notice"');
    expect(html).not.toContain('data-testid="mcp-worktree-shared-banner"');
    expect(html).not.toContain('data-testid="mcp-native-config-notices"');
    expect(html).not.toContain('data-testid="mcp-untrusted-banner"');
    expect(html).toContain('data-testid="mcp-conflict-badge-user-gh"');
    expect(html).toContain('data-mcp-status="connecting"');
    expect(html).toContain('data-testid="mcp-toggle-workspace:repo-mcp"');
    expect(html).toContain('data-testid="mcp-probe-btn-workspace:repo-mcp"');
    expect(html).not.toContain(
      'data-testid="mcp-review-btn-workspace:repo-mcp"',
    );
    // User MCP rows expose click-to-edit pressable, icon probe, overflow menu, and toggle switch.
    expect(html).toContain('data-slot="pressable"');
    expect(html).toContain('data-testid="mcp-probe-btn-user-gh"');
    expect(html).toContain('data-testid="mcp-more-btn-user-gh"');
    expect(html).toContain('data-testid="mcp-toggle-user-gh"');
    // Provider-native row is strictly read-only (no toggle, edit, overflow menu, or probe buttons).
    expect(html).not.toContain('data-testid="mcp-toggle-native:claude:github"');
    expect(html).not.toContain(
      'data-testid="mcp-edit-btn-native:claude:github"',
    );
    expect(html).not.toContain(
      'data-testid="mcp-more-btn-native:claude:github"',
    );
    expect(html).not.toContain(
      'data-testid="mcp-probe-btn-native:claude:github"',
    );
    expect(html).toContain("stdio · Claude (~/.claude.json)");
    expect(html).toContain('title="未连接"');
    const nativeSection =
      html.split('data-testid="mcp-native-section"')[1] ?? "";
    expect(nativeSection).not.toContain("未连接");
    expect(nativeSection).toContain('title="智能体内置配置（只读）"');
    // Failed server row includes inline summary and diagnostic popover trigger.
    expect(html).toContain('data-testid="mcp-inline-failure-row"');
    expect(html).toContain('data-testid="mcp-diagnostic-trigger"');
  });

  test("renders connected tool count badge when not actively probing and renders provider selector", () => {
    const builtins = Object.values(createDefaultBuiltinInstances());
    const html = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        providerInstances: builtins,
        selectedProviderInstanceId: "claude",
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: NOOP,
        snapshot: SAMPLE_SNAPSHOT,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );

    expect(html).toContain('data-testid="extensions-provider-selector"');
    expect(html).not.toContain('data-testid="external-mcp-unsupported-notice"');
    expect(html).toContain('data-testid="mcp-tool-count-user-gh"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="mcp-tools-list-user-gh"');
    expect(html).toContain("4");
  });

  test("enables external MCP for Pi and shows capability-driven unsupported notice for dynamically negotiated ACP", () => {
    const builtins = Object.values(createDefaultBuiltinInstances());
    const piBuiltin = builtins.find((inst) => inst.providerKind === "pi");
    if (!piBuiltin) {
      throw new Error("Expected builtin Pi provider instance");
    }

    // 1. Pi now supports external MCP via dynamic extension registration, so no unsupported notice appears.
    const builtinPiHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        providerInstances: builtins,
        selectedProviderInstanceId: piBuiltin.id,
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: NOOP,
        snapshot: SAMPLE_SNAPSHOT,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(builtinPiHtml).not.toContain(
      'data-testid="external-mcp-unsupported-notice"',
    );
    expect(builtinPiHtml).not.toContain("Pi 1.0");

    // 2. Disabled custom Pi instance also reflects `externalMcp: true` baseline.
    const disabledCustomPi = {
      ...piBuiltin,
      id: "custom-pi-team",
      displayName: "Team Pi",
      enabled: false,
    };
    const customPiHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        providerInstances: [...builtins, disabledCustomPi],
        selectedProviderInstanceId: disabledCustomPi.id,
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: NOOP,
        snapshot: SAMPLE_SNAPSHOT,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(customPiHtml).not.toContain(
      'data-testid="external-mcp-unsupported-notice"',
    );

    // 3. Generic ACP instance dynamically negotiated as not supporting external MCP.
    const acpCustom = {
      id: "acp-custom-no-mcp",
      providerKind: "acp" as const,
      displayName: "Custom ACP",
      accentColor: "slate" as const,
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: {
        providerKind: "acp" as const,
        source: "local" as const,
        agentId: null,
        commandPath: "/usr/bin/my-acp",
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
    const acpHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        providerInstances: [...builtins, acpCustom],
        selectedProviderInstanceId: acpCustom.id,
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: NOOP,
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          providerInstanceId: acpCustom.id,
          providerSupportsExternalMcp: false,
        },
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(acpHtml).toContain('data-testid="external-mcp-unsupported-notice"');
  });

  test("renders expandable MCP tools list with tool names, descriptions, and empty notice", async () => {
    await i18n.changeLanguage("zh-CN");
    const populatedHtml = renderHtml(
      createElement(McpToolsListPanel, {
        serverId: "user-gh",
        tools: [
          { name: "search_issues", description: "Search issues across repos" },
          { name: "get_me", description: null },
        ],
      }),
    );
    expect(populatedHtml).toContain('data-testid="mcp-tools-list-user-gh"');
    expect(populatedHtml).toContain(
      'data-testid="mcp-tool-item-user-gh-search_issues"',
    );
    expect(populatedHtml).toContain("search_issues");
    expect(populatedHtml).toContain("Search issues across repos");
    expect(populatedHtml).toContain(
      'data-testid="mcp-tool-item-user-gh-get_me"',
    );

    const emptyHtml = renderHtml(
      createElement(McpToolsListPanel, {
        serverId: "user-empty",
        tools: [],
      }),
    );
    expect(emptyHtml).toContain('data-testid="mcp-tools-list-user-empty"');
    expect(emptyHtml).toContain(i18n.t("extensions.mcp.toolsListEmpty"));
  });

  test("renders Failure Diagnostic popover body with stage, Pamu Error ID, missing env vars, and redacted stderr copy action", () => {
    const html = renderHtml(
      createElement(McpFailureDiagnosticBody, {
        diagnostic: SAMPLE_DIAGNOSTIC,
        copied: false,
        onCopyStderr: NOOP,
      }),
    );

    expect(html).toContain('data-testid="mcp-failure-diagnostic-body"');
    expect(html).toContain("MCP-AB12CD34");
    expect(html).toContain('data-testid="mcp-diagnostic-stage"');
    expect(html).toContain("GITHUB_TOKEN");
    expect(html).toContain("fatal: token [REDACTED] rejected");
    expect(html).toContain('data-testid="mcp-diagnostic-copy-stderr"');
  });

  test("hydrates edit draft with 3-state secret placeholders and builds valid create/update payloads without echoing raw secrets", () => {
    const storedConfig: ExternalMcpServerConfig = {
      id: "remote-1",
      name: "Linear",
      enabled: true,
      transport: {
        type: "streamable_http",
        url: "https://mcp.linear.app/sse",
        auth: { kind: "bearer", tokenSecretRef: "sec_bearer_123" },
        headers: [
          {
            name: "X-Workspace-Key",
            sensitive: true,
            value: null,
            secretRef: "sec_hdr_456",
          },
          {
            name: "X-Client",
            sensitive: false,
            value: "pamu",
            secretRef: null,
          },
        ],
      },
    };

    const draft = draftFromExternalMcpConfig(storedConfig);
    expect(draft.hasStoredBearerToken).toBe(true);
    expect(draft.bearerAction).toBe("keep");
    expect(draft.bearerToken).toBe("");
    expect(draft.headerRows[0]?.hasStoredSecret).toBe(true);
    expect(draft.headerRows[0]?.secretAction).toBe("keep");
    expect(draft.headerRows[0]?.value).toBe("");

    // Render edit dialog and ensure opaque secretRef is never shown as plaintext input value.
    const html = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "edit",
          initialDraft: draft,
          editingServerId: storedConfig.id,
          onSubmitUpdate: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(html).toContain('data-testid="mcp-bearer-stored-placeholder"');
    expect(html).toContain('data-testid="mcp-header-stored-placeholder"');
    expect(html).not.toContain("sec_bearer_123");
    expect(html).not.toContain("sec_hdr_456");

    // Unchanged save preserves secrets via `{ action: "keep" }`.
    const updatePayload = buildUpdateExternalMcpInput("remote-1", draft);
    expect(updatePayload.transport?.type).toBe("streamable_http");
    if (updatePayload.transport?.type === "streamable_http") {
      expect(updatePayload.transport.auth).toEqual({
        kind: "bearer",
        token: { action: "keep" },
      });
      expect(updatePayload.transport.headers?.[0]?.secret).toEqual({
        action: "keep",
      });
    }

    // Explicit clear emits `{ action: "clear" }` and create validation enforces command/name.
    const clearedDraft = { ...draft, bearerAction: "clear" as const };
    const clearedUpdate = buildUpdateExternalMcpInput("remote-1", clearedDraft);
    if (clearedUpdate.transport?.type === "streamable_http") {
      expect(clearedUpdate.transport.auth).toEqual({
        kind: "bearer",
        token: { action: "clear" },
      });
    }

    const emptyDraft = createEmptyExternalMcpDraft();
    expect(validateExternalMcpDraft(emptyDraft)).toBe("validationNameRequired");
    const validStdio = buildCreateExternalMcpInput({
      ...emptyDraft,
      name: "fs",
      command: "npx",
      args: ["-y", "  ", "", "@modelcontextprotocol/server-filesystem", "."],
    });
    expect(validStdio.transport).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "  ", "", "@modelcontextprotocol/server-filesystem", "."],
      env: [],
    });
  });

  test("aligns External MCP and Provider SecretField trim() behavior identically across keep, set, and clear", () => {
    const cases: Array<{
      hasStoredSecret: boolean;
      mode: "keep" | "set" | "clear";
      inputValue: string;
    }> = [
      { hasStoredSecret: true, mode: "keep", inputValue: "  ignored  " },
      { hasStoredSecret: true, mode: "set", inputValue: "  tok_live_123  " },
      { hasStoredSecret: true, mode: "set", inputValue: "   \t  " },
      { hasStoredSecret: false, mode: "set", inputValue: "   " },
      { hasStoredSecret: false, mode: "set", inputValue: "\nsecret_val\n" },
      { hasStoredSecret: true, mode: "clear", inputValue: "  ignored  " },
      { hasStoredSecret: false, mode: "clear", inputValue: "" },
    ];

    for (const entry of cases) {
      const expected = compileSecretFieldPatch(entry);
      const httpUpdate = buildUpdateExternalMcpInput("remote-parity", {
        ...createEmptyExternalMcpDraft(),
        name: "Parity",
        transportKind: "streamable_http",
        url: "https://mcp.example.com",
        authKind: "bearer",
        hasStoredBearerToken: entry.hasStoredSecret,
        bearerAction: entry.mode,
        bearerToken: entry.inputValue,
        headerRows: [
          {
            rowId: "h-1",
            name: "X-Api-Key",
            sensitive: true,
            value: entry.inputValue,
            hasStoredSecret: entry.hasStoredSecret,
            secretAction: entry.mode,
          },
        ],
      });
      expect(httpUpdate.transport?.type).toBe("streamable_http");
      if (httpUpdate.transport?.type === "streamable_http") {
        expect(httpUpdate.transport.auth).toEqual({
          kind: "bearer",
          token: expected,
        });
        expect(httpUpdate.transport.headers?.[0]?.secret).toEqual(expected);
      }

      const stdioUpdate = buildUpdateExternalMcpInput("stdio-parity", {
        ...createEmptyExternalMcpDraft(),
        name: "StdioParity",
        transportKind: "stdio",
        command: "node",
        envRows: [
          {
            rowId: "e-1",
            name: "API_TOKEN",
            sensitive: true,
            value: entry.inputValue,
            hasStoredSecret: entry.hasStoredSecret,
            secretAction: entry.mode,
          },
        ],
      });
      expect(stdioUpdate.transport?.type).toBe("stdio");
      if (stdioUpdate.transport?.type === "stdio") {
        expect(stdioUpdate.transport.env?.[0]?.secret).toEqual(expected);
      }
    }
  });

  test("keeps MCP form key stable across same-server re-renders and surfaces async rejection toasts", async () => {
    const serverA1: ExternalMcpServerConfig = {
      id: "mcp-a",
      name: "Alpha",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: [],
        env: [],
      },
    };
    const serverA2: ExternalMcpServerConfig = { ...serverA1 };
    const serverB: ExternalMcpServerConfig = { ...serverA1, id: "mcp-b" };

    expect(buildExternalMcpFormKey(true, serverA1)).toBe(
      buildExternalMcpFormKey(true, serverA2),
    );
    expect(buildExternalMcpFormKey(true, serverA1)).not.toBe(
      buildExternalMcpFormKey(true, serverB),
    );
    expect(buildExternalMcpFormKey(false, serverA1)).not.toBe(
      buildExternalMcpFormKey(true, serverA1),
    );

    const toast = createToastCapture();
    try {
      const busyTransitions: boolean[] = [];
      const ok = await runMcpBusyMutation(
        (nextBusy) => busyTransitions.push(nextBusy),
        async () => {
          throw new Error("MCP storage write failed");
        },
      );
      expect(ok).toBe(false);
      expect(busyTransitions).toEqual([true, false]);
      expect(toast.latestError()).toContain("MCP storage write failed");
    } finally {
      toast.dispose();
    }
  });

  test("renders Native MCP one-click import trigger, conflict rename/overwrite dialog, and redacted secret prompts", async () => {
    const preview: NativeMcpImportPreview = {
      provider: "claude",
      sourceName: "github",
      sourceLabel: "Claude (~/.claude.json)",
      sourcePath: "~/.claude.json",
      transportKind: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      droppedCwd: true,
      nativeEnabled: true,
      url: null,
      env: [
        {
          name: "GITHUB_TOKEN",
          value: `\${env:GITHUB_TOKEN}`,
          sensitive: false,
          redacted: false,
        },
        {
          name: "LITERAL_SECRET",
          value: null,
          sensitive: true,
          redacted: true,
        },
      ],
      headers: [],
      redactedFields: ["LITERAL_SECRET"],
      overridesNativeOnSameName: false,
    };

    const snapshotWithPreview: WorkspaceExtensionsSnapshot = {
      ...SAMPLE_SNAPSHOT,
      mcpServers: SAMPLE_SNAPSHOT.mcpServers.map((srv) =>
        srv.source === "provider_native"
          ? { ...srv, nativeImportPreview: preview }
          : srv,
      ),
    };

    // Section 3 renders the one-click Import button on native rows while keeping toggle/edit/probe absent.
    const sectionHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        snapshot: snapshotWithPreview,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
        onImportNativeServer: NOOP,
      }),
    );
    expect(sectionHtml).toContain(
      'data-testid="mcp-import-btn-native:claude:github"',
    );

    // Pure conflict & request builders handle rename suggestions, shadowing, and explicit overwrite cleanly.
    expect(
      suggestUniqueNativeImportName(
        "github",
        new Set(["github", "github-imported"]),
      ),
    ).toBe("github-imported-2");

    const conflictCtx = deriveNativeImportConflictContext({
      preview,
      targetName: "GitHub",
      existingUserServers: [{ id: "user-gh", name: "github" }],
      workspaceServers: [{ name: "github" }],
    });
    expect(conflictCtx.matchingUserServer?.id).toBe("user-gh");
    expect(conflictCtx.shadowsWorkspaceServer).toBe(true);
    expect(conflictCtx.sameNameAsNative).toBe(true);
    expect(conflictCtx.suggestedUniqueName).toBe("github-imported");

    const builtReq = buildNativeImportRequest({
      preview,
      targetName: "github-imported",
      enabled: true,
      overwriteExisting: false,
      envFillValues: { LITERAL_SECRET: "  new-secret-val  ", EMPTY: "   " },
      headerFillValues: {},
    });
    expect(builtReq).toEqual({
      provider: "claude",
      sourceName: "github",
      targetName: "github-imported",
      enabled: true,
      conflictStrategy: "fail_on_conflict",
      envFills: [
        { name: "LITERAL_SECRET", value: "new-secret-val", sensitive: true },
      ],
      headerFills: [],
    });

    // Dialog renders extracted config, preserved `${env:VAR}`, conflict warning, rename suggestion, overwrite checkbox, and secret input.
    await i18n.changeLanguage("zh-CN");
    const zhDialogHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(NativeMcpImportDialogBody, {
          preview,
          existingUserServers: [{ id: "user-gh", name: "github" }],
          workspaceServers: [{ name: "github" }],
          onSubmitImport: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(zhDialogHtml).toContain(
      'data-testid="native-mcp-import-dialog-body"',
    );
    expect(zhDialogHtml).toContain(`\${env:GITHUB_TOKEN}`);
    expect(zhDialogHtml).toContain(
      'data-testid="native-import-conflict-alert"',
    );
    expect(zhDialogHtml).toContain(
      'data-testid="native-import-rename-suggestion"',
    );
    expect(zhDialogHtml).toContain(
      'data-testid="native-import-overwrite-checkbox"',
    );
    expect(zhDialogHtml).toContain(
      'data-testid="native-import-relation-notice"',
    );
    expect(zhDialogHtml).toContain(
      'data-testid="native-import-redacted-section"',
    );
    expect(zhDialogHtml).toContain(
      'data-testid="native-import-env-fill-LITERAL_SECRET"',
    );
    expect(zhDialogHtml).not.toContain("线程");

    await i18n.changeLanguage("en-US");
    const enDialogHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(NativeMcpImportDialogBody, {
          preview,
          existingUserServers: [{ id: "user-gh", name: "github" }],
          workspaceServers: [],
          onSubmitImport: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(enDialogHtml).toContain("Import MCP server");
    expect(enDialogHtml).toContain("Keys in the original file were cleared");
  });

  test("keeps section Add button outline and shows dashed empty state with single filled CTA when no user servers exist", () => {
    const nativeOnlySnapshot: WorkspaceExtensionsSnapshot = {
      ...SAMPLE_SNAPSHOT,
      mcpServers: SAMPLE_SNAPSHOT.mcpServers.filter(
        (srv) => srv.source === "provider_native",
      ),
    };
    const html = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        snapshot: nativeOnlySnapshot,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );

    expect(html).not.toContain('data-testid="mcp-add-server-btn"');
    expect(html).toContain('data-testid="mcp-refresh-btn"');
    expect(html).toContain('data-testid="mcp-user-empty-state"');
    const emptyAddBtnTag =
      html.match(
        /<button[^>]*data-testid="mcp-empty-add-server-btn"[^>]*>/,
      )?.[0] ?? "";
    expect(emptyAddBtnTag).toContain('data-variant="default"');
    expect(html).toContain('data-testid="mcp-native-section"');
    expect(html).not.toContain('data-testid="mcp-user-section"');
    expect(html).not.toContain('data-testid="mcp-workspace-section"');
    const nativeSectionTag =
      html.match(/<div[^>]*data-testid="mcp-native-section"[^>]*>/)?.[0] ?? "";
    expect(nativeSectionTag).toContain("bg-card");
    expect(nativeSectionTag).toContain("border-border");
  });

  test("formats clean single-line technical metadata from userConfigs and hides decorative transport badges", () => {
    const userConfigs: ExternalMcpServerConfig[] = [
      {
        id: "user-gh",
        name: "github",
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: [],
        },
      },
      {
        id: "user-broken",
        name: "broken-remote",
        enabled: true,
        transport: {
          type: "streamable_http",
          url: "https://mcp.example.com/api",
          headers: [],
          auth: { kind: "none" },
        },
      },
    ];
    const html = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        userConfigs,
        snapshot: SAMPLE_SNAPSHOT,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );

    expect(html).toContain(
      "stdio · npx -y @modelcontextprotocol/server-github",
    );
    expect(html).toContain("HTTP · https://mcp.example.com/api");
    expect(html).toContain("stdio · Claude (~/.claude.json)");
    expect(html).not.toContain("本地命令 (stdio)");
    expect(html).not.toContain('data-slot="badge" >Claude (~/.claude.json)');

    expect(
      formatMcpServerSummary({
        server: SAMPLE_SERVERS[0] as McpServerState,
        userConfig: userConfigs[0],
        statusLabel: "已连接",
      }),
    ).toEqual({
      text: "stdio · npx -y @modelcontextprotocol/server-github",
      mono: true,
      title: "npx -y @modelcontextprotocol/server-github",
    });
    expect(
      formatMcpServerSummary({
        server: SAMPLE_SERVERS[1] as McpServerState,
        userConfig: userConfigs[1],
        statusLabel: "失败",
      }),
    ).toEqual({
      text: "HTTP · https://mcp.example.com/api",
      mono: true,
      title: "https://mcp.example.com/api",
    });
    expect(
      formatMcpServerSummary({
        server: {
          ...(SAMPLE_SERVERS[1] as McpServerState),
          transportKind: "sse",
        },
        userConfig: {
          id: "user-sse",
          name: "sse-srv",
          enabled: true,
          transport: {
            type: "sse",
            url: "https://sse.example.com/events",
            headers: [],
            auth: { kind: "none" },
          },
        },
        statusLabel: "已连接",
      }),
    ).toEqual({
      text: "SSE · https://sse.example.com/events",
      mono: true,
      title: "https://sse.example.com/events",
    });
    expect(
      formatMcpServerSummary({
        server: SAMPLE_SERVERS[0] as McpServerState,
        statusLabel: "已连接",
      }),
    ).toEqual({
      text: "stdio · 已连接",
      mono: false,
    });
    expect(
      formatMcpServerSummary({
        server: {
          ...(SAMPLE_SERVERS[2] as McpServerState),
          status: "connected",
        },
        statusLabel: "已连接",
      }),
    ).toEqual({
      text: "stdio · 已连接",
      mono: false,
    });
    expect(
      formatMcpServerSummary({
        server: {
          ...(SAMPLE_SERVERS[2] as McpServerState),
          status: "disconnected",
        },
        statusLabel: "未连接",
      }),
    ).toEqual({
      text: "stdio",
      mono: false,
    });
    expect(
      formatMcpServerSummary({
        server: SAMPLE_SERVERS[3] as McpServerState,
        statusLabel: "未连接",
      }),
    ).toEqual({
      text: "stdio · Claude (~/.claude.json)",
      mono: false,
      title: "~/.claude.json",
    });
    expect(
      redactMcpDisplayUrl(
        "https://user:token@mcp.example.com/api?api_key=secret#frag",
      ),
    ).toBe("https://mcp.example.com/api");
    expect(
      formatMcpServerSummary({
        server: SAMPLE_SERVERS[1] as McpServerState,
        userConfig: {
          id: "user-broken",
          name: "broken-remote",
          enabled: true,
          transport: {
            type: "streamable_http",
            url: "https://user:token@mcp.example.com/api?api_key=secret#frag",
            headers: [],
            auth: { kind: "none" },
          },
        },
        statusLabel: "失败",
      }),
    ).toEqual({
      text: "HTTP · https://mcp.example.com/api",
      mono: true,
      title: "https://mcp.example.com/api",
    });
  });

  test("renders MCP diagnostics banner in workspace scope, hides workspace alerts in global scope, styles disabled rows, searches redacted config text, and renders AppSelect in form", () => {
    const diagSnapshot: WorkspaceExtensionsSnapshot = {
      ...SAMPLE_SNAPSHOT,
      diagnostics: [
        {
          domain: "mcp",
          code: "workspace_mcp_parse_failed",
          severity: "warning",
          path: ".mcp.json",
          message: "Failed to parse .mcp.json",
        },
      ],
    };

    const workspaceHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        snapshot: diagSnapshot,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(workspaceHtml).toContain(
      'data-testid="extensions-diagnostics-banner"',
    );
    expect(workspaceHtml).toContain("MCP 配置诊断：0 个错误，1 个警告");

    const globalHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: NOOP,
        snapshot: diagSnapshot,
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(globalHtml).not.toContain(
      'data-testid="extensions-diagnostics-banner"',
    );
    expect(globalHtml).not.toContain(
      'data-testid="mcp-worktree-shared-banner"',
    );
    expect(globalHtml).not.toContain('data-testid="mcp-untrusted-banner"');
    expect(globalHtml).not.toContain('data-testid="mcp-native-config-notices"');

    const disabledHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: NOOP,
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          diagnostics: [],
          mcpServers: [
            {
              ...(SAMPLE_SERVERS[0] as McpServerState),
              enabled: false,
              status: "disabled",
            },
          ],
        },
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(disabledHtml).toContain("border-control-border");
    expect(disabledHtml).toContain("text-muted-foreground");

    const userConfigById = new Map<string, ExternalMcpServerConfig>([
      [
        "user-gh",
        {
          id: "user-gh",
          name: "github",
          enabled: true,
          transport: {
            type: "stdio",
            command: "uvx",
            args: ["server-github"],
            env: [],
          },
        },
      ],
      [
        "user-broken",
        {
          id: "user-broken",
          name: "broken-remote",
          enabled: true,
          transport: {
            type: "streamable_http",
            url: "https://user:token@mcp.example.com/api?api_key=secret#frag",
            headers: [],
            auth: { kind: "none" },
          },
        },
      ],
    ]);
    expect(
      groupMcpServers(SAMPLE_SERVERS, "uvx", userConfigById).userPamu.map(
        (s) => s.id,
      ),
    ).toEqual(["user-gh"]);
    expect(
      groupMcpServers(
        SAMPLE_SERVERS,
        "mcp.example.com",
        userConfigById,
      ).userPamu.map((s) => s.id),
    ).toEqual(["user-broken"]);
    expect(
      groupMcpServers(SAMPLE_SERVERS, "secret", userConfigById).userPamu,
    ).toHaveLength(0);

    const formStdioHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: createEmptyExternalMcpDraft(),
          onSubmitCreate: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(formStdioHtml).toContain('data-testid="mcp-form-transport"');

    const formRemoteHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: {
            ...createEmptyExternalMcpDraft(),
            transportKind: "streamable_http",
          },
          onSubmitCreate: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(formRemoteHtml).toContain('data-testid="mcp-form-auth"');
  });

  test("keeps create submit clickable for inline validation, disables clean edit submit, and renders flush AppDialogFooter", () => {
    const emptyCreateHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: createEmptyExternalMcpDraft(),
          onSubmitCreate: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(emptyCreateHtml).toContain('data-slot="dialog-footer"');
    const createSubmitTag =
      emptyCreateHtml.match(
        /<button[^>]*data-testid="mcp-form-submit"[^>]*>/,
      )?.[0] ?? "";
    expect(createSubmitTag).toContain('data-variant="default"');
    expect(createSubmitTag).not.toContain('disabled=""');

    const cleanEditHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "edit",
          editingServerId: "srv-1",
          initialDraft: {
            ...createEmptyExternalMcpDraft(),
            name: "github",
            command: "npx",
          },
          onSubmitUpdate: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    const cleanEditSubmitTag =
      cleanEditHtml.match(
        /<button[^>]*data-testid="mcp-form-submit"[^>]*>/,
      )?.[0] ?? "";
    expect(cleanEditSubmitTag).toContain('data-variant="outline"');
    expect(cleanEditSubmitTag).toContain('disabled=""');

    const validCreateHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: {
            ...createEmptyExternalMcpDraft(),
            name: "github",
            command: "npx",
          },
          onSubmitCreate: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    const readySubmitTag =
      validCreateHtml.match(
        /<button[^>]*data-testid="mcp-form-submit"[^>]*>/,
      )?.[0] ?? "";
    expect(readySubmitTag).toContain('data-variant="default"');
    expect(readySubmitTag).not.toContain('disabled=""');
  });

  test("prefers live externalMcpSupported=false prop over stale snapshot.providerSupportsExternalMcp=true", () => {
    const html = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        externalMcpSupported: false,
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          providerSupportsExternalMcp: true,
        },
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );

    expect(html).toContain('data-testid="external-mcp-unsupported-notice"');
  });

  test("validates env URL templates, preserves custom headers for auth=none, and renders override/disabled/droppedCwd states", () => {
    // `${env:VAR}` template URLs pass validation while invalid schemes/whitespace fail.
    expect(
      validateExternalMcpDraft({
        ...createEmptyExternalMcpDraft(),
        name: "tpl-remote",
        transportKind: "streamable_http",
        url: `https://\${env:MCP_HOST}/mcp`,
      }),
    ).toBeNull();
    expect(
      validateExternalMcpDraft({
        ...createEmptyExternalMcpDraft(),
        name: "bad-remote",
        transportKind: "streamable_http",
        url: "ftp://example.com/mcp",
      }),
    ).toBe("validationUrlRequired");
    expect(
      validateExternalMcpDraft({
        ...createEmptyExternalMcpDraft(),
        name: "ws-remote",
        transportKind: "streamable_http",
        url: "https://example.com/has space",
      }),
    ).toBe("validationUrlRequired");

    // `authKind: "none"` preserves custom non-Authorization headers.
    const noneInput = buildCreateExternalMcpInput({
      ...createEmptyExternalMcpDraft(),
      name: "no-auth",
      transportKind: "streamable_http",
      url: "https://example.com/mcp",
      authKind: "none",
      headerRows: [
        {
          rowId: "h-custom",
          name: "X-Custom",
          sensitive: false,
          value: "acme",
          hasStoredSecret: false,
          secretAction: "set",
        },
      ],
    });
    expect(noneInput.transport.type).toBe("streamable_http");
    if (noneInput.transport.type === "streamable_http") {
      expect(noneInput.transport.headers).toEqual([
        {
          name: "X-Custom",
          sensitive: false,
          value: "acme",
          secret: { action: "clear" },
        },
      ]);
    }

    // Override badge for user_pamu + native disabled badge for provider_native.
    const overrideHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: NOOP,
        userConfigs: [
          {
            id: "user-gh",
            name: "github",
            enabled: false,
            transport: { type: "stdio", command: "npx", args: [], env: [] },
          },
        ],
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          mcpServers: SAMPLE_SNAPSHOT.mcpServers.map((srv) =>
            srv.id === "native:claude:github"
              ? {
                  ...srv,
                  enabled: false,
                  status: "disabled" as const,
                  nativeImportPreview: {
                    provider: "claude",
                    sourceName: "github",
                    sourceLabel: "Claude",
                    sourcePath: "~/.claude.json",
                    transportKind: "stdio" as const,
                    command: "npx",
                    args: [],
                    droppedCwd: true,
                    nativeEnabled: false,
                    url: null,
                    env: [],
                    headers: [],
                    redactedFields: [],
                    overridesNativeOnSameName: true,
                  },
                }
              : srv,
          ),
        },
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(overrideHtml).toContain(
      'data-testid="mcp-workspace-override-badge-user-gh"',
    );
    expect(overrideHtml).not.toContain(
      'data-testid="mcp-native-disabled-badge-native:claude:github"',
    );
    expect(overrideHtml).toContain("原配置已停用");

    // Import dialog displays droppedCwd notice and disabled hint when nativeEnabled is false.
    const importHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(NativeMcpImportDialogBody, {
          preview: {
            provider: "claude",
            sourceName: "disabled-srv",
            sourceLabel: "Claude",
            sourcePath: "~/.claude.json",
            transportKind: "stdio",
            command: "npx",
            args: [],
            droppedCwd: true,
            nativeEnabled: false,
            url: null,
            env: [],
            headers: [],
            redactedFields: [],
            overridesNativeOnSameName: true,
          },
          existingUserServers: [],
          workspaceServers: [],
          onSubmitImport: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(importHtml).toContain(
      'data-testid="native-import-dropped-cwd-notice"',
    );
    expect(importHtml).toContain('data-testid="native-import-disabled-hint"');
  });

  test("validateExternalMcpDraft mirrors Rust remote MCP URL template rules", async () => {
    const { createEmptyExternalMcpDraft, validateExternalMcpDraft } =
      await import("@/features/extensions/mcp/mcpHelpers");
    const tok = (inner: string) => ["$", "{", inner, "}"].join("");
    const check = (url: string) =>
      validateExternalMcpDraft({
        ...createEmptyExternalMcpDraft(),
        name: "remote",
        transportKind: "streamable_http",
        url,
      });

    expect(check(`https://${tok("env:MCP_HOST")}/mcp`)).toBeNull();
    expect(check(tok("env:MCP_URL"))).toBeNull();
    expect(check(`http://localhost:${tok("env:MCP_PORT")}/mcp`)).toBeNull();
    expect(
      check(`https://${tok("env:HOST")}:${tok("env:PORT")}/mcp`),
    ).toBeNull();
    expect(check(`https://[::1]:${tok("env:PORT")}/mcp`)).toBeNull();
    expect(check(`https://user:${tok("env:PASS")}@example.com/mcp`)).toBeNull();
    expect(check("https://api.example.com/mcp")).toBeNull();
    expect(check(`http://localhost:${tok("env:PORT")}:extra/mcp`)).toBe(
      "validationUrlRequired",
    );
    expect(check(`https://api.example.com/${["$", "{env:FOO"].join("")}`)).toBe(
      "validationUrlRequired",
    );
    expect(check(`https://${tok("FOO")}/mcp`)).toBe("validationUrlRequired");
    expect(check(`https://${tok("env:")}/mcp`)).toBe("validationUrlRequired");
  });

  test("parseMcpJsonSnippet parses single/multi-server payloads, flags literal secrets, and preserves env refs", () => {
    const tok = (inner: string) => ["$", "{", inner, "}"].join("");
    const envRef = tok("env:MY_ORG_TOKEN");

    const syntheticGhToken = "ghp_synthetic_test_token";

    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: {
              GITHUB_TOKEN: syntheticGhToken,
              ORG_TOKEN: envRef,
              LOG_LEVEL: "info",
            },
          },
          remote: {
            type: "sse",
            serverUrl: "https://mcp.example.com/sse",
            headers: {
              Authorization: "Bearer sk-ant-supersecret123456",
              "X-Trace": envRef,
            },
          },
        },
      }),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.servers).toHaveLength(2);
    expect(parsed.totalSensitiveFields).toBe(2);

    const gh = parsed.servers[0]?.input;
    expect(gh?.name).toBe("github");
    expect(gh?.transport.type).toBe("stdio");
    if (gh?.transport.type === "stdio") {
      const ghToken = gh.transport.env?.find((e) => e.name === "GITHUB_TOKEN");
      expect(ghToken?.sensitive).toBe(true);
      expect(ghToken?.secret).toEqual({
        action: "set",
        value: syntheticGhToken,
      });
      const orgToken = gh.transport.env?.find((e) => e.name === "ORG_TOKEN");
      expect(orgToken?.sensitive).toBe(false);
      expect(orgToken?.value).toBe(envRef);
    }

    const remote = parsed.servers[1]?.input;
    expect(remote?.transport.type).toBe("sse");
    if (remote?.transport.type === "sse") {
      expect(remote.transport.auth).toEqual({
        kind: "bearer",
        token: { action: "set", value: "sk-ant-supersecret123456" },
      });
      const trace = remote.transport.headers?.find((h) => h.name === "X-Trace");
      expect(trace?.sensitive).toBe(false);
      expect(trace?.value).toBe(envRef);
    }

    // VS Code `servers` wrapper is also supported.
    const vscodeParsed = parseMcpJsonSnippet(
      JSON.stringify({
        servers: {
          local: { command: "node", args: ["server.js"] },
        },
      }),
    );
    expect(vscodeParsed.ok).toBe(true);

    // Error cases return typed validation codes.
    expect(parseMcpJsonSnippet("   ")).toEqual({
      ok: false,
      errorCode: "validationJsonRequired",
    });
    expect(parseMcpJsonSnippet("{ bad json")).toEqual({
      ok: false,
      errorCode: "validationJsonInvalid",
    });
    expect(parseMcpJsonSnippet('{"mcpServers":{}}')).toEqual({
      ok: false,
      errorCode: "validationJsonEmpty",
    });
    expect(
      parseMcpJsonSnippet('{"mcpServers":{"bad":{"url":"ftp://nope"}}}'),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonEntryInvalid",
      serverName: "bad",
    });
  });

  test("ExternalMcpFormDialogBody shows Form/JSON toggle in create and edit modes and surfaces native MCP diagnostics globally", () => {
    const createHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: createEmptyExternalMcpDraft(),
          onCancel: NOOP,
        }),
      ),
    );
    expect(createHtml).toContain('data-testid="mcp-form-input-mode"');
    expect(createHtml).toContain('data-testid="mcp-form-name"');

    const jsonModeHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: createEmptyExternalMcpDraft(),
          initialInputMode: "json",
          onCancel: NOOP,
        }),
      ),
    );
    expect(jsonModeHtml).toContain('data-testid="mcp-form-json"');
    expect(jsonModeHtml).not.toContain('data-testid="mcp-form-name"');

    const editHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "edit",
          initialDraft: createEmptyExternalMcpDraft(),
          editingServerId: "user-gh",
          onCancel: NOOP,
        }),
      ),
    );
    expect(editHtml).toContain('data-testid="mcp-form-input-mode"');

    // Global scope renders native IDE MCP diagnostics while still hiding workspace_mcp_* diagnostics.
    const nativeDiagHtml = renderHtml(
      createElement(ExternalMcpSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: NOOP,
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          diagnostics: [
            {
              domain: "mcp",
              code: "native_mcp_parse_failed",
              severity: "warning",
              path: "~/.cursor/mcp.json",
              message: "Invalid JSON",
            },
          ],
        },
        onRefresh: NOOP,
        onAddServer: NOOP,
        onEditServer: NOOP,
        onCloneServer: NOOP,
        onDeleteServer: NOOP,
        onToggleServer: NOOP,
        onProbeServer: NOOP,
      }),
    );
    expect(nativeDiagHtml).toContain(
      'data-testid="extensions-diagnostics-banner"',
    );
  });

  test("rejects non-object mcpServers wrappers, oversized JSON pastes, and prunes created batch entries", () => {
    expect(parseMcpJsonSnippet('{"mcpServers": null}')).toEqual({
      ok: false,
      errorCode: "validationJsonInvalid",
    });
    expect(parseMcpJsonSnippet('{"mcpServers": []}')).toEqual({
      ok: false,
      errorCode: "validationJsonInvalid",
    });
    expect(parseMcpJsonSnippet('{"servers": "oops"}')).toEqual({
      ok: false,
      errorCode: "validationJsonInvalid",
    });

    const oversized = `{"mcpServers":{"a":{"command":"echo","args":["${"x".repeat(MAX_MCP_JSON_PASTE_BYTES)}"]}}}`;
    expect(parseMcpJsonSnippet(oversized)).toEqual({
      ok: false,
      errorCode: "validationJsonTooLarge",
    });

    const tooManyEntries = Object.fromEntries(
      Array.from({ length: MAX_MCP_JSON_PASTE_SERVERS + 1 }, (_, idx) => [
        `srv-${idx}`,
        { command: "npx", args: [`pkg-${idx}`] },
      ]),
    );
    expect(
      parseMcpJsonSnippet(JSON.stringify({ mcpServers: tooManyEntries })),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonTooManyServers",
    });

    const pruned = pruneCreatedMcpJsonEntries(
      JSON.stringify({
        mcpServers: {
          first: { command: "npx", args: ["a"] },
          second: { command: "npx", args: ["b"] },
        },
      }),
      ["first"],
    );
    const parsedPruned = JSON.parse(pruned) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(parsedPruned.mcpServers)).toEqual(["second"]);

    // Round 8: compact JSON whose pretty-printed form exceeds 256 KiB falls back to compact output,
    // and server name "__proto__" is retained as an own property.
    const bigArgs = Array.from({ length: 120 }, () => "x".repeat(30));
    const compactServers: Record<string, unknown> = {
      done: { command: "npx", args: ["ok"] },
    };
    for (let i = 0; i < 60; i += 1) {
      compactServers[`s${i}`] = { command: "npx", args: bigArgs };
    }
    const compactRaw = JSON.stringify({ mcpServers: compactServers });
    expect(compactRaw.length).toBeLessThan(256 * 1024);
    const prunedCompact = pruneCreatedMcpJsonEntries(compactRaw, ["done"]);
    expect(
      new TextEncoder().encode(prunedCompact).byteLength,
    ).toBeLessThanOrEqual(256 * 1024);
    expect(parseMcpJsonSnippet(prunedCompact).ok).toBe(true);

    const protoRaw =
      '{"mcpServers":{"done":{"command":"npx"},"__proto__":{"command":"node"}}}';
    const prunedProto = pruneCreatedMcpJsonEntries(protoRaw, ["done"]);
    const parsedProto = JSON.parse(prunedProto) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.hasOwn(parsedProto.mcpServers, "__proto__")).toBe(true);

    // Verify borderless json preview and linked label on footer enabled switch.
    const jsonPreviewHtml = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(ExternalMcpFormDialogBody, {
          mode: "create",
          initialDraft: createEmptyExternalMcpDraft(),
          initialInputMode: "json",
          onCancel: NOOP,
        }),
      ),
    );
    expect(jsonPreviewHtml).toMatch(
      /<label[^>]*for="[^"]+"[^>]*>.*启用.*<\/label>/,
    );
  });

  test("classifies allowlisted token/author/public-key env vars accurately, rejects duplicate names and multi-byte oversized JSON, deduplicates Authorization headers, and enforces maxRows", async () => {
    // Allowlisted non-sensitive names vs true secret keys.
    const classified = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          demo: {
            command: "npx",
            args: ["srv"],
            env: {
              MAX_TOKENS: "4096",
              AUTHOR: "dev",
              PUBLIC_KEY: "ssh-ed25519 AAA",
              ACCESS_TOKENS: "tok-1",
              API_KEY: "key-2",
            },
          },
        },
      }),
    );
    expect(classified.ok).toBe(true);
    if (classified.ok) {
      expect(classified.servers[0]?.sensitiveFieldCount).toBe(2);
    }

    // Duplicate trimmed names fail with validationJsonDuplicateName.
    expect(
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: {
            " demo ": { command: "echo", args: [] },
            demo: { command: "echo", args: [] },
          },
        }),
      ),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonDuplicateName",
      serverName: "demo",
    });

    // Multi-byte UTF-8 CJK payload below JS char length limit still triggers UTF-8 byte cap.
    const cjkPayload = `{"mcpServers":{"cjk":{"command":"echo","args":["${"中".repeat(90_000)}"]}}}`;
    expect(cjkPayload.length).toBeLessThan(MAX_MCP_JSON_PASTE_BYTES);
    expect(parseMcpJsonSnippet(cjkPayload)).toEqual({
      ok: false,
      errorCode: "validationJsonTooLarge",
    });

    // Case-insensitive duplicate Authorization or custom headers are rejected explicitly.
    expect(
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: {
            remote: {
              url: "https://example.com/mcp",
              headers: {
                Authorization: "Bearer first-token",
                authorization: "Bearer second-token",
                "X-Trace": "1",
              },
            },
          },
        }),
      ),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonDuplicateHeader",
      serverName: "remote",
      headerName: "authorization",
    });

    expect(
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: {
            remote: {
              url: "https://example.com/mcp",
              headers: {
                "X-Trace": "1",
                "x-trace": "2",
              },
            },
          },
        }),
      ),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonDuplicateHeader",
      serverName: "remote",
      headerName: "x-trace",
    });

    // SecretKeyValueRowsEditor enforces maxRows and emits #1 fallback ARIA label for empty key.
    await i18n.changeLanguage("en-US");
    const editorHtml = renderHtml(
      createElement(SecretKeyValueRowsEditor, {
        rows: [
          {
            rowId: "r-1",
            name: "",
            sensitive: false,
            value: "plain-draft",
            hasStoredSecret: false,
            secretMode: "set",
          },
        ],
        maxRows: 1,
        label: "Environment",
        addLabel: "Add row",
        keyLabel: "Variable name",
        valueLabel: "Variable value",
        keyPlaceholder: "KEY",
        valuePlaceholder: "VALUE",
        secretPlaceholder: "SECRET",
        sensitiveLabel: "Secret",
        removeLabel: "Remove",
        addButtonTestId: "kv-add-btn",
        onChange: NOOP,
      }),
    );
    expect(editorHtml).toContain("1/1");
    expect(editorHtml).toContain('aria-label="Variable name #1"');
    expect(editorHtml).toMatch(
      /<button(?=[^>]*data-testid="kv-add-btn")(?=[^>]*disabled="")[^>]*>/,
    );
  });

  test("round9: MCP JSON paste detects embedded secrets, 3-segment JWTs, punctuated keys, env duplicates, and bounds", () => {
    const embedded = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          srv: {
            command: "node",
            args: ["index.js"],
            env: {
              SERVICE_CONFIG: "token=sk-ant-1234567890abcdef",
              TWO_SEG_NON_JWT: "eyJabcdefghij.eyJklmnopqrst",
              THREE_SEG_JWT: "eyJabcdefghij.eyJklmnopqrst.sig1234567890abcdef",
              PROMPT_TOKENS: "42",
            },
          },
        },
      }),
    );
    expect(embedded.ok).toBe(true);
    if (embedded.ok) {
      const env = embedded.servers[0]?.input.transport;
      if (env?.type === "stdio") {
        const entries = env.env ?? [];
        expect(
          entries.find((e) => e.name === "SERVICE_CONFIG")?.sensitive,
        ).toBe(true);
        expect(
          entries.find((e) => e.name === "TWO_SEG_NON_JWT")?.sensitive,
        ).toBe(false);
        expect(entries.find((e) => e.name === "THREE_SEG_JWT")?.sensitive).toBe(
          true,
        );
        expect(entries.find((e) => e.name === "PROMPT_TOKENS")?.sensitive).toBe(
          false,
        );
      }
    }

    // Invalid env var name with punctuation is rejected pre-submit.
    expect(
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: {
            srv: {
              command: "node",
              env: { "PROMPT.TOKENS": "42" },
            },
          },
        }),
      ),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonInvalidEnvName",
      serverName: "srv",
      envName: "PROMPT.TOKENS",
    });

    // Case-insensitive duplicate env var names are rejected pre-submit.
    expect(
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: {
            srv: {
              command: "node",
              env: { API_FLAG: "1", api_flag: "2" },
            },
          },
        }),
      ),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonDuplicateEnv",
      serverName: "srv",
      envName: "api_flag",
    });

    // Args cap (128) is rejected pre-submit.
    expect(
      parseMcpJsonSnippet(
        JSON.stringify({
          mcpServers: {
            srv: {
              command: "node",
              args: Array.from({ length: 129 }, (_, idx) => `arg-${idx}`),
            },
          },
        }),
      ),
    ).toEqual({
      ok: false,
      errorCode: "validationJsonTooManyArgs",
      serverName: "srv",
      maxCount: 128,
    });
  });

  test("round10: classifies URL userinfo, query secrets, non-leading auth schemes, delimited prefixes, and trailing-dot tokens as sensitive", () => {
    const envRef = (name: string) => `${String.fromCharCode(36)}{env:${name}}`;
    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          srv: {
            command: "node",
            env: {
              PROXY_URL: "https://admin:secret@proxy.internal:8080",
              DATABASE_LINK: "postgres://user:pass@db.internal:5432/app",
              HOOK_ENDPOINT: "https://hooks.internal/notify?api_key=abc123456",
              ALT_ENDPOINT: "https://hooks.internal/notify?key=xyz123456",
              TEMPLATE_URL: `https://${envRef("USER")}:${envRef("PASS")}@proxy.internal:8080?token=${envRef("TOK")}`,
              EMBEDDED_SCHEME: "prefix, Bearer real-token-value-12345",
              SAFE_HEADER_TEMPLATE: `prefix, Bearer ${envRef("API_TOKEN")}`,
              DELIMITED_KEY: "prefix_sk-ant-1234567890abcdef",
              TRAILING_DOT_AKIA: "See AKIA1234567890ABCDEF.",
              TRAILING_DOT_JWT:
                "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345.",
            },
          },
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const transport = parsed.servers[0]?.input.transport;
    expect(transport?.type).toBe("stdio");
    if (transport?.type !== "stdio") return;
    const envRows = transport.env ?? [];
    const isSensitive = (name: string) =>
      envRows.find((row) => row.name === name)?.sensitive;
    expect(isSensitive("PROXY_URL")).toBe(true);
    expect(isSensitive("DATABASE_LINK")).toBe(true);
    expect(isSensitive("HOOK_ENDPOINT")).toBe(true);
    expect(isSensitive("ALT_ENDPOINT")).toBe(true);
    expect(isSensitive("TEMPLATE_URL")).toBe(false);
    expect(isSensitive("EMBEDDED_SCHEME")).toBe(true);
    expect(isSensitive("SAFE_HEADER_TEMPLATE")).toBe(false);
    expect(isSensitive("DELIMITED_KEY")).toBe(true);
    expect(isSensitive("TRAILING_DOT_AKIA")).toBe(true);
    expect(isSensitive("TRAILING_DOT_JWT")).toBe(true);
  });

  test("round11: mixed literal and env-ref credentials stay sensitive and non-string env/header/arg entries fail validation", () => {
    const envRef = (name: string) => `${String.fromCharCode(36)}{env:${name}}`;
    const mixed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          srv: {
            command: "node",
            env: {
              MIXED_QUERY: `https://hooks.internal/x?api_key=sk_live_abc${envRef("SUFFIX")}`,
              MIXED_SCHEME: `Bearer real_secret_${envRef("SUFFIX")}`,
              PURE_SCHEME: `Bearer ${envRef("API_KEY")}`,
            },
          },
        },
      }),
    );
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      const transport = mixed.servers[0]?.input.transport;
      if (transport?.type === "stdio") {
        const rows = transport.env ?? [];
        expect(rows.find((r) => r.name === "MIXED_QUERY")?.sensitive).toBe(
          true,
        );
        expect(rows.find((r) => r.name === "MIXED_SCHEME")?.sensitive).toBe(
          true,
        );
        expect(rows.find((r) => r.name === "PURE_SCHEME")?.sensitive).toBe(
          false,
        );
      }
    }

    for (const badConfig of [
      { command: "node", env: { PORT: 8080 } },
      { command: "node", env: "not-an-object" },
      { command: "node", args: ["--port", 8080] },
      { command: "node", args: "--port 8080" },
      { url: "https://example.com/mcp", headers: { "X-Num": 42 } },
      { url: "https://example.com/mcp", headers: ["X-Bad"] },
    ]) {
      expect(
        parseMcpJsonSnippet(JSON.stringify({ mcpServers: { bad: badConfig } })),
      ).toEqual({
        ok: false,
        errorCode: "validationJsonEntryInvalid",
        serverName: "bad",
      });
    }
  });

  test("round12: classifies opaque key-value credentials as sensitive and formats busy batch outcome", () => {
    const envRef = (name: string) => `${String.fromCharCode(36)}{env:${name}}`;
    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          srv: {
            command: "node",
            env: {
              OPAQUE_PAIR: "password=hunter2;api_key=mycustomopaquevalue",
              FLAG_CRED: "--api-key=mycustom123",
              TEMPLATE_PAIR: `api_key=${envRef("MY_KEY")}`,
            },
          },
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const transport = parsed.servers[0]?.input.transport;
      if (transport?.type === "stdio") {
        const rows = transport.env ?? [];
        expect(rows.find((r) => r.name === "OPAQUE_PAIR")?.sensitive).toBe(
          true,
        );
        expect(rows.find((r) => r.name === "FLAG_CRED")?.sensitive).toBe(true);
        expect(rows.find((r) => r.name === "TEMPLATE_PAIR")?.sensitive).toBe(
          false,
        );
      }
    }

    const busyMsg = formatBatchCreateOutcomeError({ status: "busy" }, i18n.t);
    expect(busyMsg).toBe(i18n.t("extensions.mcp.form.batchBusy"));
    expect(busyMsg).not.toBe("extensions.mcp.form.batchBusy");
  });

  test("round13: detects JSON-quoted and escaped credential keys inside env values while keeping env refs plaintext", () => {
    const envRef = (name: string) => `${String.fromCharCode(36)}{env:${name}}`;
    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          srv: {
            command: "node",
            env: {
              RAW_JSON: JSON.stringify({ api_key: "mycustomopaquevalue" }),
              ESCAPED_JSON: String.raw`{\"x-api-key\":\"hunter2secret\"}`,
              TOKEN_JSON: JSON.stringify({ token: "abc123opaque" }),
              TEMPLATE_JSON: JSON.stringify({ api_key: envRef("MY_KEY") }),
            },
          },
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const transport = parsed.servers[0]?.input.transport;
    if (transport?.type !== "stdio") throw new Error("expected stdio");
    const rows = transport.env ?? [];
    expect(rows.find((r) => r.name === "RAW_JSON")?.sensitive).toBe(true);
    expect(rows.find((r) => r.name === "ESCAPED_JSON")?.sensitive).toBe(true);
    expect(rows.find((r) => r.name === "TOKEN_JSON")?.sensitive).toBe(true);
    expect(rows.find((r) => r.name === "TEMPLATE_JSON")?.sensitive).toBe(false);
  });
});
