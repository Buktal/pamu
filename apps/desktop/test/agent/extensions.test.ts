/**
 * Behavior tests for workspace extensions, external MCP CRUD & probe transport shards,
 * Rust-exported capacity upper bounds, and stable CommandFailureCode decoding.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  COMMAND_FAILURE_CODES,
  CURRENT_SETTINGS_VERSION,
  EXTERNAL_MCP_PING_TIMEOUT_MS,
  EXTERNAL_MCP_PROBE_MAX_CONCURRENCY,
  EXTERNAL_MCP_PROBE_TIMEOUT_MS,
  EXTERNAL_MCP_STDERR_MAX_BYTES,
  MAX_PROJECT_RULE_PREVIEW_BYTES,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_USER_EXTERNAL_MCP_SERVERS,
  MAX_WORKSPACE_EXTENSION_TRUST_RECORDS,
  MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
  MAX_WORKSPACE_PROJECT_RULES,
  MAX_WORKSPACE_SKILLS,
} from "@pamu/contracts";
import { CommandFailure, decodeCommandFailure } from "@/agent/errors";
import {
  cloneExternalMcpServer,
  createExternalMcpServer,
  deleteExternalMcpServer,
  getWorkspaceExtensions,
  grantWorkspaceExtensionTrust,
  listExternalMcpServers,
  probeExternalMcp,
  revokeWorkspaceExtensionTrust,
  setWorkspaceExtensionOverride,
  updateExternalMcpServer,
} from "@/agent/extensions";
import { createHostExtensionsCommands } from "@/agent/tauri/host/extensionsCommands";
import { createRuntimeExtensionsCommands } from "@/agent/tauri/runtime/extensionsCommands";
import { createFakeTauriBridge } from "../support/fakeTauriBridge";
import {
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

describe("workspace extensions and external MCP transport and contracts", () => {
  test("exports workspace extension upper bounds, settings v5, and failure codes from Rust single source", () => {
    expect(CURRENT_SETTINGS_VERSION).toBe(5);
    expect(MAX_USER_EXTERNAL_MCP_SERVERS).toBe(64);
    expect(MAX_WORKSPACE_EXTERNAL_MCP_SERVERS).toBe(64);
    expect(MAX_WORKSPACE_EXTENSION_TRUST_RECORDS).toBe(256);
    expect(MAX_WORKSPACE_PROJECT_RULES).toBe(32);
    expect(MAX_PROJECT_RULE_PREVIEW_BYTES).toBe(100 * 1024);
    expect(MAX_WORKSPACE_SKILLS).toBe(128);
    expect(MAX_SKILL_DESCRIPTION_CHARS).toBe(250);
    expect(EXTERNAL_MCP_STDERR_MAX_BYTES).toBe(4 * 1024);
    expect(EXTERNAL_MCP_PROBE_TIMEOUT_MS).toBe(30_000);
    expect(EXTERNAL_MCP_PING_TIMEOUT_MS).toBe(5_000);
    expect(EXTERNAL_MCP_PROBE_MAX_CONCURRENCY).toBe(4);

    for (const code of [
      "external_mcp_limit_reached",
      "external_mcp_not_found",
      "external_mcp_invalid_config",
      "external_mcp_untrusted",
      "external_mcp_disabled",
      "external_mcp_probe_failed",
      "external_mcp_probe_timeout",
      "workspace_extension_trust_limit_reached",
      "workspace_extension_trust_corrupt",
      "workspace_extension_not_ready",
    ] as const) {
      expect(COMMAND_FAILURE_CODES).toContain(code);
      const decoded = decodeCommandFailure({
        code,
        errorId: "err-ext-1",
        message: "test",
      });
      expect(decoded).toBeInstanceOf(CommandFailure);
      expect(decoded.code).toBe(code);
      expect(decoded.errorId).toBe("err-ext-1");
    }
  });

  test("maps all host external MCP and runtime extension commands onto exact Tauri IPC names", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        shell_list_external_mcp_servers: () => [],
        shell_create_external_mcp_server: () => ({}),
        shell_update_external_mcp_server: () => ({}),
        shell_clone_external_mcp_server: () => ({}),
        shell_delete_external_mcp_server: () => undefined,
        agent_get_workspace_extensions: () => ({}),
        agent_grant_workspace_extension_trust: () => [],
        agent_revoke_workspace_extension_trust: () => undefined,
        agent_set_workspace_extension_override: () => ({}),
        agent_probe_external_mcp: () => ({}),
      },
    });
    const hostShard = createHostExtensionsCommands(fake.bridge);
    const runtimeShard = createRuntimeExtensionsCommands(fake.bridge);

    await hostShard.listExternalMcpServers();
    await hostShard.createExternalMcpServer({
      name: "GitHub",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: ["-y", "demo-mcp"],
        cwd: null,
        env: [],
      },
    });
    await hostShard.updateExternalMcpServer({
      id: "github",
      enabled: false,
    });
    await hostShard.cloneExternalMcpServer({
      serverId: "github",
      newName: "GitHub Staging",
    });
    await hostShard.deleteExternalMcpServer("github");

    await runtimeShard.getWorkspaceExtensions({
      workspaceId: "ws-1",
      forceRefresh: true,
    });
    await runtimeShard.grantWorkspaceExtensionTrust({
      workspaceId: "ws-1",
      items: [
        {
          extensionKind: "mcp_server",
          itemKey: "repo-mcp",
          declarationDigest: "a".repeat(64),
        },
      ],
    });
    await runtimeShard.revokeWorkspaceExtensionTrust({
      workspaceId: "ws-1",
    });
    await runtimeShard.setWorkspaceExtensionOverride({
      workspaceId: "ws-1",
      extensionKind: "mcp_server",
      itemKey: "repo-mcp",
      enabled: false,
    });
    await runtimeShard.probeExternalMcp({
      serverId: "github",
      workspaceId: "ws-1",
    });

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "shell_list_external_mcp_servers",
      "shell_create_external_mcp_server",
      "shell_update_external_mcp_server",
      "shell_clone_external_mcp_server",
      "shell_delete_external_mcp_server",
      "agent_get_workspace_extensions",
      "agent_grant_workspace_extension_trust",
      "agent_revoke_workspace_extension_trust",
      "agent_set_workspace_extension_override",
      "agent_probe_external_mcp",
    ]);
  });

  test("delegates extension facade entry points through scoped test transports", async () => {
    installTestTransports({
      shell: {
        listExternalMcpServers: async () => [],
        createExternalMcpServer: async (input) => ({
          id: "github",
          name: input.name,
          enabled: input.enabled,
          transport: {
            type: "stdio",
            command: "npx",
            args: [],
            cwd: null,
            env: [],
          },
        }),
        updateExternalMcpServer: async (input) => ({
          id: input.id,
          name: input.name ?? "GitHub",
          enabled: input.enabled ?? true,
          transport: {
            type: "stdio",
            command: "npx",
            args: [],
            cwd: null,
            env: [],
          },
        }),
        cloneExternalMcpServer: async (params) => ({
          id: `${params.serverId}-copy`,
          name: params.newName ?? "Copy",
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: [],
            cwd: null,
            env: [],
          },
        }),
        deleteExternalMcpServer: async () => {},
      },
      agent: {
        getWorkspaceExtensions: async () => ({
          workspaceId: "ws-1",
          executionRoot: "/repo",
          isManagedWorktree: false,
          providerInstanceId: "claude",
          rules: [],
          rulesTruncated: false,
          skills: [],
          skillsTruncated: false,
          mcpServers: [],
          workspaceMcpTruncated: false,
          nativeConfigNotices: [],
          diagnostics: [],
          untrustedCount: 0,
          failedMcpCount: 0,
          untrustedDigest: "",
        }),
        grantWorkspaceExtensionTrust: async (req) =>
          req.items.map((item) => ({
            workspaceId: req.workspaceId,
            extensionKind: item.extensionKind,
            itemKey: item.itemKey,
            declarationDigest: item.declarationDigest,
            grantedAt: 1000,
            updatedAt: 1000,
          })),
        revokeWorkspaceExtensionTrust: async () => {},
        setWorkspaceExtensionOverride: async (req) => ({
          workspaceId: req.workspaceId,
          extensionKind: req.extensionKind,
          itemKey: req.itemKey,
          enabled: req.enabled,
          updatedAt: 1000,
        }),
        probeExternalMcp: async (req) => ({
          serverId: req.serverId,
          status: "connected",
          toolCount: 2,
          tools: [],
          latencyMs: 42,
          diagnostic: null,
        }),
      },
    });

    expect(await listExternalMcpServers()).toEqual([]);
    const created = await createExternalMcpServer({
      name: "GitHub",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: [],
        cwd: null,
        env: [],
      },
    });
    expect(created.id).toBe("github");
    expect(
      (await updateExternalMcpServer({ id: "github", enabled: false })).enabled,
    ).toBe(false);
    expect((await cloneExternalMcpServer({ serverId: "github" })).id).toBe(
      "github-copy",
    );
    await deleteExternalMcpServer("github");

    const snap = await getWorkspaceExtensions({ workspaceId: "ws-1" });
    expect(snap.workspaceId).toBe("ws-1");
    const trusts = await grantWorkspaceExtensionTrust({
      workspaceId: "ws-1",
      items: [
        {
          extensionKind: "mcp_server",
          itemKey: "repo-mcp",
          declarationDigest: "b".repeat(64),
        },
      ],
    });
    expect(trusts).toHaveLength(1);
    await revokeWorkspaceExtensionTrust({ workspaceId: "ws-1" });
    const override = await setWorkspaceExtensionOverride({
      workspaceId: "ws-1",
      extensionKind: "mcp_server",
      itemKey: "repo-mcp",
      enabled: false,
    });
    expect(override.enabled).toBe(false);
    const probe = await probeExternalMcp({ serverId: "github" });
    expect(probe.toolCount).toBe(2);
  });
});
