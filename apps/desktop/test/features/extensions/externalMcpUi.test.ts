/**
 * Behavior and rendering tests for External MCP UI:
 * Settings -> Extensions -> External MCP view (scope switching, 3-section grouping, user CRUD
 * with 3-state secret placeholders, provider-native read-only & OverridingNative badges,
 * Test Connection states, Failure Diagnostic popover, untrusted row detail hiding, redacted
 * trust review modal with stale_digest & worktree shared trust & native config notices).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ExternalMcpServerConfig,
  McpFailureDiagnostic,
  McpServerState,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createDefaultBuiltinInstances } from "@/agent/shell";
import { Dialog } from "@/components/ui/dialog";
import {
  buildCreateExternalMcpInput,
  buildExternalMcpFormKey,
  buildUpdateExternalMcpInput,
  createEmptyExternalMcpDraft,
  draftFromExternalMcpConfig,
  ExternalMcpFormDialogBody,
  ExternalMcpSectionBody,
  groupMcpServers,
  McpFailureDiagnosticBody,
  McpToolsListPanel,
  runMcpBusyMutation,
  validateExternalMcpDraft,
  WorkspaceTrustReviewDialogBody,
} from "@/features/extensions";
import i18n from "@/i18n";
import { getToastSnapshot } from "@/state";
import { resetAppStateForTests } from "../../support/resetAppState";

afterEach(() => {
  resetAppStateForTests();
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
    trustStatus: null,
    declarationDigest: null,
    redactedDeclarationJson: null,
    conflictState: "overriding_native",
    toolCount: 4,
    tools: [{ name: "search_issues", description: "Search issues" }],
    lastDiagnostic: null,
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
    trustStatus: null,
    declarationDigest: null,
    redactedDeclarationJson: null,
    conflictState: "none",
    toolCount: null,
    tools: [],
    lastDiagnostic: SAMPLE_DIAGNOSTIC,
  },
  {
    id: "workspace:repo-mcp",
    name: "repo-mcp",
    source: "workspace_declaration",
    sourceLabel: ".mcp.json",
    sourcePath: ".mcp.json",
    transportKind: "stdio",
    enabled: false,
    status: "untrusted",
    trustStatus: "stale_digest",
    declarationDigest: "sha256-abcdef1234567890",
    redactedDeclarationJson:
      '{\n  "command": "node",\n  "env": {\n    "SECRET_API_KEY": "[REDACTED]"\n  }\n}',
    conflictState: "none",
    toolCount: null,
    tools: [],
    lastDiagnostic: null,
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
    trustStatus: null,
    declarationDigest: null,
    redactedDeclarationJson: null,
    conflictState: "shadowed_by_pamu",
    toolCount: null,
    tools: [],
    lastDiagnostic: null,
  },
];

const SAMPLE_SNAPSHOT: WorkspaceExtensionsSnapshot = {
  workspaceId: "ws-1",
  executionRoot: "/repo/pamu-demo",
  isManagedWorktree: true,
  providerInstanceId: "claude",
  rules: [],
  rulesTruncated: false,
  skills: [],
  skillsTruncated: false,
  mcpServers: SAMPLE_SERVERS,
  workspaceMcpTruncated: false,
  nativeConfigNotices: [
    {
      provider: "antigravity",
      relativePath: ".gemini/settings.json",
      summary: "Native workspace settings cannot be disabled via ACP.",
    },
  ],
  diagnostics: [],
  untrustedCount: 1,
  failedMcpCount: 1,
  untrustedDigest: "digest-1",
};

const NOOP = () => {};

function renderHtml(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

describe("Settings -> Extensions -> External MCP UI", () => {
  test("groups servers into user, workspace, and provider-native sections with search filtering", () => {
    const all = groupMcpServers(SAMPLE_SERVERS, "");
    expect(all.userPamu.map((s) => s.id)).toEqual(["user-gh", "user-broken"]);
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

  test("renders 3 sections, OverridingNative badge, probing state, untrusted detail hiding, worktree banner, and native config notice", () => {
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
        onOpenReview: NOOP,
        onRevokeServer: NOOP,
        onRevokeAllWorkspace: NOOP,
      }),
    );

    expect(html).toContain('data-testid="mcp-scope-selector"');
    expect(html).toContain("pamu-demo");
    expect(html).toContain('data-testid="pi-mcp-unsupported-notice"');
    expect(html).toContain("Pi 1.0");
    expect(html).toContain('data-testid="mcp-worktree-shared-banner"');
    expect(html).toContain('data-testid="mcp-native-config-notices"');
    expect(html).toContain(".gemini/settings.json");
    expect(html).toContain('data-testid="mcp-untrusted-banner"');
    expect(html).toContain('data-testid="mcp-conflict-badge-user-gh"');
    expect(html).toContain('data-mcp-status="connecting"');
    expect(html).toContain(
      'data-testid="mcp-untrusted-summary-workspace:repo-mcp"',
    );
    expect(html).toContain('data-testid="mcp-stale-badge-workspace:repo-mcp"');
    // Untrusted workspace list row must NEVER leak redacted JSON or env key details inline.
    expect(html).not.toContain("SECRET_API_KEY");
    // Provider-native row is strictly read-only (no toggle, edit, delete, or probe buttons).
    expect(html).not.toContain('data-testid="mcp-toggle-native:claude:github"');
    expect(html).not.toContain(
      'data-testid="mcp-edit-btn-native:claude:github"',
    );
    expect(html).not.toContain(
      'data-testid="mcp-probe-btn-native:claude:github"',
    );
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
        onOpenReview: NOOP,
        onRevokeServer: NOOP,
        onRevokeAllWorkspace: NOOP,
      }),
    );

    expect(html).toContain('data-testid="extensions-provider-selector"');
    expect(html).toContain('data-testid="mcp-tool-count-user-gh"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="mcp-tools-list-user-gh"');
    expect(html).toContain("4");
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

  test("renders Redacted Trust Review dialog with stale_digest badge, redacted JSON preview, worktree banner, and native notices", () => {
    const workspaceServer = SAMPLE_SERVERS.find(
      (s) => s.id === "workspace:repo-mcp",
    ) as McpServerState;

    const html = renderHtml(
      createElement(
        Dialog,
        { open: true },
        createElement(WorkspaceTrustReviewDialogBody, {
          servers: [workspaceServer],
          isManagedWorktree: true,
          nativeConfigNotices: SAMPLE_SNAPSHOT.nativeConfigNotices,
          onApproveServer: NOOP,
          onApproveAll: NOOP,
          onRevokeServer: NOOP,
          onRevokeAll: NOOP,
          onClose: NOOP,
        }),
      ),
    );

    expect(html).toContain('data-testid="workspace-trust-review-body"');
    expect(html).toContain('data-testid="review-worktree-shared-banner"');
    expect(html).toContain('data-testid="review-native-config-notices"');
    expect(html).toContain(
      'data-testid="trust-review-stale-workspace:repo-mcp"',
    );
    expect(html).toContain(
      'data-testid="trust-review-json-workspace:repo-mcp"',
    );
    expect(html).toContain("[REDACTED]");
    expect(html).toContain('data-testid="trust-approve-workspace:repo-mcp"');
    expect(html).toContain('data-testid="trust-review-approve-all"');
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
      expect(updatePayload.transport.headers[0]?.secret).toEqual({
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
      argsText: "-y\n@modelcontextprotocol/server-filesystem\n.",
    });
    expect(validStdio.transport).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      cwd: null,
      env: [],
    });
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
        cwd: null,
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

    const busyTransitions: boolean[] = [];
    const ok = await runMcpBusyMutation(
      (nextBusy) => busyTransitions.push(nextBusy),
      async () => {
        throw new Error("MCP storage write failed");
      },
    );
    expect(ok).toBe(false);
    expect(busyTransitions).toEqual([true, false]);
    expect(getToastSnapshot().latestError).toContain(
      "MCP storage write failed",
    );
  });
});
