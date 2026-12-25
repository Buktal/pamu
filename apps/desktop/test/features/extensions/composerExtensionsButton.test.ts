/**
 * Behavior and rendering tests for Composer Extensions control:
 * Non-blocking Composer Extensions compact button (unread dot with per-digest dismissal and
 * re-appearance on `.mcp.json` change, error dot on failed MCP, low-profile neutral state)
 * and lightweight Popover summary (rules/skills counts, MCP list, inline error, revoke trust,
 * and one-click jump to Settings -> Extensions).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceExtensionsSnapshot } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  ComposerExtensionsPopoverBody,
  computeComposerExtensionIndicator,
  useExtensionUnreadStore,
} from "@/features/extensions";
import i18n from "@/i18n";
import { useNavigationStore } from "@/state";

afterEach(() => {
  resetAppStateForTests();
});

const BASE_SNAPSHOT: WorkspaceExtensionsSnapshot = {
  workspaceId: "ws-1",
  executionRoot: "/repo/demo",
  isManagedWorktree: false,
  providerInstanceId: "claude",
  providerSupportsExternalMcp: true,
  rules: [
    {
      id: "r1",
      title: "CLAUDE.md",
      scope: "repo_root",
      effectiveness: "active",
      recognizedBy: ["claude"],
      displayPath: "CLAUDE.md",
      relativePath: "CLAUDE.md",
      workspaceId: "ws-1",
      sizeBytes: 120,
      truncated: false,
      preview: "# Rules",
      diagnostic: null,
    },
    {
      id: "r2",
      title: "AGENTS.md",
      scope: "repo_root",
      effectiveness: "other_provider",
      recognizedBy: ["codex"],
      displayPath: "AGENTS.md",
      relativePath: "AGENTS.md",
      workspaceId: "ws-1",
      sizeBytes: 80,
      truncated: false,
      preview: "# Agents",
      diagnostic: null,
    },
  ],
  rulesTruncated: false,
  skills: [
    {
      id: "s1",
      name: "deploy-check",
      description: "Validate deploy",
      descriptionTruncated: false,
      scope: "workspace",
      recognizedBy: ["claude"],
      sourceLabel: ".agents/skills/deploy-check/SKILL.md",
      displayPath: ".agents/skills/deploy-check/SKILL.md",
      relativePath: ".agents/skills/deploy-check/SKILL.md",
      workspaceId: "ws-1",
      shadowsUserGlobal: true,
      shadowedByWorkspace: false,
      disabledInWorkspace: false,
    },
    {
      id: "s2",
      name: "deploy-check",
      description: "Global shadowed",
      descriptionTruncated: false,
      scope: "user_global",
      recognizedBy: ["claude"],
      sourceLabel: "~/.agents/skills/deploy-check/SKILL.md",
      displayPath: "~/.agents/skills/deploy-check/SKILL.md",
      relativePath: null,
      workspaceId: null,
      shadowsUserGlobal: false,
      shadowedByWorkspace: true,
      disabledInWorkspace: false,
    },
  ],
  skillsTruncated: false,
  mcpServers: [
    {
      id: "user-1",
      name: "docs-mcp",
      source: "user_pamu",
      sourceLabel: "Pamu User",
      sourcePath: null,
      transportKind: "stdio",
      enabled: true,
      status: "failed",
      trustStatus: null,
      declarationDigest: null,
      redactedDeclarationJson: null,
      conflictState: "none",
      toolCount: null,
      tools: [],
      lastDiagnostic: {
        kind: "command_not_found",
        failedStage: "process_spawn",
        errorId: "MCP-11223344",
        summary: "Failed to launch MCP stdio command 'missing-bin'",
        missingEnvVars: [],
        stderrTail: null,
      },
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
      status: "connected",
      trustStatus: "trusted",
      declarationDigest: "sha256-trusted",
      redactedDeclarationJson: "{}",
      conflictState: "none",
      toolCount: 2,
      tools: [],
      lastDiagnostic: null,
      nativeImportPreview: null,
    },
  ],
  workspaceMcpTruncated: false,
  nativeConfigNotices: [],
  diagnostics: [],
  untrustedCount: 1,
  failedMcpCount: 1,
  untrustedDigest: "digest-v1",
};

const NOOP = () => {};

describe("Composer Extensions compact button & popover", () => {
  test("computes unread dot with per-digest dismissal, re-surfacing when digest changes, error dot, and neutral state", () => {
    // 1. Untrusted present and not dismissed -> unread dot active.
    const initial = computeComposerExtensionIndicator(BASE_SNAPSHOT, null);
    expect(initial.tone).toBe("untrusted");
    expect(initial.showUnreadDot).toBe(true);
    expect(initial.showErrorDot).toBe(true);
    expect(initial.activeRulesCount).toBe(1);
    expect(initial.activeSkillsCount).toBe(1);

    // 2. Dismiss current digest -> unread dot disappears, falls back to error dot because failedMcpCount = 1.
    useExtensionUnreadStore
      .getState()
      .dismissUntrustedDigest("ws-1", "digest-v1");
    expect(
      useExtensionUnreadStore
        .getState()
        .isUntrustedDigestDismissed("ws-1", "digest-v1"),
    ).toBe(true);

    const afterDismiss = computeComposerExtensionIndicator(
      BASE_SNAPSHOT,
      useExtensionUnreadStore.getState().dismissedDigestByScope["ws-1"],
    );
    expect(afterDismiss.showUnreadDot).toBe(false);
    expect(afterDismiss.showErrorDot).toBe(true);
    expect(afterDismiss.tone).toBe("error");

    // 3. `.mcp.json` changes -> digest becomes digest-v2 -> unread dot re-appears automatically!
    const changed = computeComposerExtensionIndicator(
      { ...BASE_SNAPSHOT, untrustedDigest: "digest-v2" },
      useExtensionUnreadStore.getState().dismissedDigestByScope["ws-1"],
    );
    expect(changed.showUnreadDot).toBe(true);
    expect(changed.tone).toBe("untrusted");

    // 4. Healthy with zero untrusted and zero failures -> neutral low-profile tone.
    const healthy = computeComposerExtensionIndicator(
      {
        ...BASE_SNAPSHOT,
        untrustedCount: 0,
        failedMcpCount: 0,
        untrustedDigest: "",
      },
      null,
    );
    expect(healthy.tone).toBe("neutral");
    expect(healthy.showUnreadDot).toBe(false);
    expect(healthy.showErrorDot).toBe(false);
  });

  test("renders lightweight popover summarizing rules, skills, external MCP errors, untrusted alert, revoke button, and Settings links", () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ComposerExtensionsPopoverBody, {
          snapshot: BASE_SNAPSHOT,
          workspaceId: "ws-1",
          dismissedDigest: null,
          onDismissUntrusted: NOOP,
          onToggleServer: NOOP,
          onRevokeAllWorkspace: NOOP,
          onOpenMcpSettings: NOOP,
          onOpenRulesSettings: NOOP,
        }),
      ),
    );

    expect(html).toContain('data-testid="composer-extensions-popover"');
    expect(html).toContain('data-testid="composer-ext-rules-count"');
    expect(html).toContain('data-testid="composer-ext-skills-count"');
    expect(html).toContain('data-testid="composer-ext-untrusted-alert"');
    expect(html).toContain('data-testid="composer-ext-dismiss-untrusted"');
    expect(html).toContain('data-testid="composer-ext-review-now"');
    expect(html).toContain('data-testid="composer-ext-mcp-user-1"');
    expect(html).toContain('data-testid="composer-ext-error-user-1"');
    expect(html).toContain("missing-bin");
    expect(html).toContain('data-testid="composer-ext-revoke-all"');
    expect(html).toContain('data-testid="composer-ext-open-mcp-settings"');
    expect(html).toContain('data-testid="composer-ext-open-rules-settings"');
    expect(html).not.toContain('data-testid="external-mcp-unsupported-notice"');

    // Static or live capability `externalMcpSupported = false` shows generic capability notice.
    const unsupportedByPropHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ComposerExtensionsPopoverBody, {
          snapshot: { ...BASE_SNAPSHOT, providerInstanceId: "pi-work" },
          workspaceId: "ws-1",
          externalMcpSupported: false,
          dismissedDigest: null,
          onDismissUntrusted: NOOP,
          onToggleServer: NOOP,
          onRevokeAllWorkspace: NOOP,
          onOpenMcpSettings: NOOP,
          onOpenRulesSettings: NOOP,
        }),
      ),
    );
    expect(unsupportedByPropHtml).toContain(
      'data-testid="external-mcp-unsupported-notice"',
    );
    expect(unsupportedByPropHtml).not.toContain("Pi 1.0");

    // Dynamic ACP snapshot carrying `providerSupportsExternalMcp = false` also shows the notice.
    const unsupportedBySnapshotHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ComposerExtensionsPopoverBody, {
          snapshot: {
            ...BASE_SNAPSHOT,
            providerInstanceId: "acp-custom",
            providerSupportsExternalMcp: false,
          },
          workspaceId: "ws-1",
          dismissedDigest: null,
          onDismissUntrusted: NOOP,
          onToggleServer: NOOP,
          onRevokeAllWorkspace: NOOP,
          onOpenMcpSettings: NOOP,
          onOpenRulesSettings: NOOP,
        }),
      ),
    );
    expect(unsupportedBySnapshotHtml).toContain(
      'data-testid="external-mcp-unsupported-notice"',
    );
  });

  test("navigation store openExtensionsSettings jumps directly to External MCP or Rules & Skills scoped to workspace", () => {
    useNavigationStore.getState().openExtensionsSettings("mcp", "ws-1");
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe(
      "extensions-mcp",
    );
    expect(useNavigationStore.getState().selectedExtensionsWorkspaceId).toBe(
      "ws-1",
    );

    useNavigationStore
      .getState()
      .openExtensionsSettings("rules-skills", "ws-1");
    expect(useNavigationStore.getState().settingsSection).toBe(
      "extensions-rules-skills",
    );
  });

  test("toggleComposerMcpServer invalidates flat workspace prefix and user configs only on user_pamu toggles", async () => {
    const { QueryClient } = await import("@tanstack/react-query");
    const { installTestTransports, resetTestTransports } = await import(
      "#test/support/transportHarness"
    );
    const { toggleComposerMcpServer } = await import(
      "@/features/extensions/mcp/mcpHelpers"
    );
    const { EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY, workspaceExtensionsQueryKey } =
      await import("@/state");

    const calls: string[] = [];
    const baseServer = BASE_SNAPSHOT.mcpServers[0];
    if (!baseServer) {
      throw new Error("BASE_SNAPSHOT must include at least one MCP server");
    }
    installTestTransports({
      shell: {
        updateExternalMcpServer: async (input) => {
          calls.push("update_user");
          return {
            id: input.id,
            name: input.name ?? "docs-mcp",
            enabled: input.enabled ?? true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              cwd: null,
              env: [],
            },
          };
        },
      },
      agent: {
        setWorkspaceExtensionOverride: async (req) => {
          calls.push("set_override");
          return {
            workspaceId: req.workspaceId,
            extensionKind: req.extensionKind,
            itemKey: req.itemKey,
            enabled: req.enabled,
            updatedAt: 1000,
          };
        },
      },
    });
    try {
      const client = new QueryClient();
      const key = workspaceExtensionsQueryKey("ws-1", null, "claude");
      const refresh = async () => BASE_SNAPSHOT;

      // Toggling a user_pamu server invalidates both flat workspace prefix and user configs.
      client.setQueryData(key, BASE_SNAPSHOT);
      client.setQueryData(EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY, []);
      await toggleComposerMcpServer({
        server: baseServer,
        nextEnabled: false,
        workspaceId: "ws-1",
        queryClient: client,
        refresh,
      });
      expect(calls).toEqual(["update_user"]);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(
        client.getQueryState(EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY)
          ?.isInvalidated,
      ).toBe(true);

      // Toggling a workspace_declaration server invalidates workspace extensions without touching user configs.
      client.setQueryData(key, BASE_SNAPSHOT);
      client.setQueryData(EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY, []);
      await toggleComposerMcpServer({
        server: {
          ...baseServer,
          id: "workspace:repo-mcp",
          name: "repo-mcp",
          source: "workspace_declaration",
        },
        nextEnabled: false,
        workspaceId: "ws-1",
        queryClient: client,
        refresh,
      });
      expect(calls).toEqual(["update_user", "set_override"]);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(
        client.getQueryState(EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY)
          ?.isInvalidated,
      ).toBe(false);
    } finally {
      resetTestTransports();
    }
  });
});
