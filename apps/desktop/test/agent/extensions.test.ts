/**
 * Behavior tests for workspace extensions, external MCP CRUD & probe transport shards,
 * Rust-exported capacity upper bounds, and stable CommandFailureCode decoding.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  COMMAND_FAILURE_CODES,
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SKILLS_REGISTRY_URL,
  EXTERNAL_MCP_PING_TIMEOUT_MS,
  EXTERNAL_MCP_PROBE_MAX_CONCURRENCY,
  EXTERNAL_MCP_PROBE_TIMEOUT_MS,
  EXTERNAL_MCP_STDERR_MAX_BYTES,
  MAX_PROJECT_RULE_PREVIEW_BYTES,
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_DIRECTORY_DEPTH,
  MAX_SKILL_FILES,
  MAX_SKILL_UNPACKED_BYTES,
  MAX_USER_EXTERNAL_MCP_SERVERS,
  MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
  MAX_WORKSPACE_PROJECT_RULES,
  MAX_WORKSPACE_SKILLS,
  SKILLS_REGISTRY_MAX_RESPONSE_BYTES,
  SKILLS_REGISTRY_MAX_RESULTS,
  SKILLS_REGISTRY_SEARCH_TIMEOUT_MS,
  SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS,
  SKILLS_REMOTE_MAX_REDIRECTS,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CommandFailure, decodeCommandFailure } from "@/agent/errors";
import {
  cancelExternalMcpOAuthLogin,
  cloneExternalMcpServer,
  createExternalMcpServer,
  deleteExternalMcpServer,
  getWorkspaceExtensions,
  importLocalSkill,
  installRemoteSkill,
  listExternalMcpServers,
  probeExternalMcp,
  searchRemoteSkills,
  setWorkspaceExtensionOverride,
  signOutExternalMcpOAuth,
  startExternalMcpOAuthLogin,
  syncSkill,
  uninstallSkill,
  updateExternalMcpServer,
} from "@/agent/extensions";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

describe("workspace extensions and external MCP transport and contracts", () => {
  test("exports workspace extension upper bounds, settings v1, and failure codes from Rust single source", () => {
    expect(CURRENT_SETTINGS_VERSION).toBe(1);
    expect(MAX_USER_EXTERNAL_MCP_SERVERS).toBe(64);
    expect(MAX_WORKSPACE_EXTERNAL_MCP_SERVERS).toBe(64);
    expect(MAX_WORKSPACE_PROJECT_RULES).toBe(32);
    expect(MAX_PROJECT_RULE_PREVIEW_BYTES).toBe(100 * 1024);
    expect(MAX_WORKSPACE_SKILLS).toBe(128);
    expect(MAX_SKILL_DESCRIPTION_CHARS).toBe(250);
    expect(MAX_SKILL_ARCHIVE_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_SKILL_UNPACKED_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_SKILL_FILES).toBe(500);
    expect(MAX_SKILL_DIRECTORY_DEPTH).toBe(8);
    expect(DEFAULT_SKILLS_REGISTRY_URL).toBe("https://skills.sh/api/search");
    expect(SKILLS_REGISTRY_SEARCH_TIMEOUT_MS).toBe(15_000);
    expect(SKILLS_REGISTRY_MAX_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
    expect(SKILLS_REGISTRY_MAX_RESULTS).toBe(50);
    expect(SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS).toBe(60_000);
    expect(SKILLS_REMOTE_MAX_REDIRECTS).toBe(3);
    expect(EXTERNAL_MCP_STDERR_MAX_BYTES).toBe(4 * 1024);
    expect(EXTERNAL_MCP_PROBE_TIMEOUT_MS).toBe(20_000);
    expect(EXTERNAL_MCP_PING_TIMEOUT_MS).toBe(5_000);
    expect(EXTERNAL_MCP_PROBE_MAX_CONCURRENCY).toBe(4);

    for (const code of [
      "external_mcp_limit_reached",
      "external_mcp_not_found",
      "external_mcp_invalid_config",
      "external_mcp_disabled",
      "external_mcp_probe_failed",
      "external_mcp_probe_timeout",
      "workspace_extension_not_ready",
      "skill_not_found",
      "skill_package_invalid",
      "skill_archive_too_large",
      "skill_unpacked_too_large",
      "skill_too_many_files",
      "skill_depth_exceeded",
      "skill_unsafe_path",
      "skill_trash_failed",
      "skill_registry_unavailable",
      "skill_remote_source_invalid",
      "skill_remote_target_blocked",
      "skill_remote_download_failed",
    ] as const) {
      expect(COMMAND_FAILURE_CODES).toContain(code);
      const decoded = decodeCommandFailure({
        code,
        errorId: "err-ext-1",
        detail: "test",
      });
      expect(decoded).toBeInstanceOf(CommandFailure);
      expect(decoded.code).toBe(code);
      expect(decoded.errorId).toBe("err-ext-1");
    }

    for (const removed of [
      "external_mcp_untrusted",
      "workspace_extension_trust_limit_reached",
      "workspace_extension_trust_corrupt",
    ]) {
      expect(COMMAND_FAILURE_CODES).not.toContain(removed as never);
    }
  });

  test("maps all host external MCP and runtime extension commands onto exact Tauri IPC names", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        shell_list_external_mcp_servers: () => [],
        shell_create_external_mcp_server: () => ({}),
        shell_update_external_mcp_server: () => ({}),
        shell_clone_external_mcp_server: () => ({}),
        shell_delete_external_mcp_server: () => undefined,
        shell_start_external_mcp_oauth_login: () => "signed_in",
        shell_cancel_external_mcp_oauth_login: () => undefined,
        shell_sign_out_external_mcp_oauth: () => undefined,
        agent_get_workspace_extensions: () => ({}),
        agent_set_workspace_extension_override: () => ({}),
        agent_probe_external_mcp: () => ({}),
        agent_import_local_skill: () => ({}),
        agent_sync_skill: () => ({}),
        agent_uninstall_skill: () => ({}),
        agent_search_remote_skills: () => ({}),
        agent_install_remote_skill: () => ({}),
      },
    });

    await listExternalMcpServers();
    await createExternalMcpServer({
      name: "GitHub",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: ["-y", "demo-mcp"],
        env: [],
      },
    });
    await updateExternalMcpServer({
      id: "github",
      enabled: false,
    });
    await cloneExternalMcpServer({
      serverId: "github",
      newName: "GitHub Staging",
    });
    await deleteExternalMcpServer("github");
    await startExternalMcpOAuthLogin("github");
    await cancelExternalMcpOAuthLogin("github");
    await signOutExternalMcpOAuth("github");

    await getWorkspaceExtensions({
      workspaceId: "ws-1",
      forceRefresh: true,
    });
    await setWorkspaceExtensionOverride({
      workspaceId: "ws-1",
      extensionKind: "mcp_server",
      extensionKey: "repo-mcp",
      isEnabled: false,
    });
    await probeExternalMcp({
      serverId: "github",
      workspaceId: "ws-1",
    });
    await importLocalSkill({
      sourcePath: "/skills/deploy.zip",
      scope: "workspace",
      workspaceId: "ws-1",
      overwriteConflicts: false,
    });
    await syncSkill({
      scope: "workspace",
      workspaceId: "ws-1",
      skillSlug: "deploy",
      overwriteConflicts: false,
    });
    await uninstallSkill({
      scope: "workspace",
      workspaceId: "ws-1",
      skillSlug: "deploy",
      force: false,
    });
    await searchRemoteSkills({
      query: "react",
      limit: 20,
    });
    await installRemoteSkill({
      source: "acme/demo-skills",
      gitRef: "main",
      subpath: "skills/react",
      scope: "workspace",
      workspaceId: "ws-1",
      overwriteConflicts: false,
    });

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "shell_list_external_mcp_servers",
      "shell_create_external_mcp_server",
      "shell_update_external_mcp_server",
      "shell_clone_external_mcp_server",
      "shell_delete_external_mcp_server",
      "shell_start_external_mcp_oauth_login",
      "shell_cancel_external_mcp_oauth_login",
      "shell_sign_out_external_mcp_oauth",
      "agent_get_workspace_extensions",
      "agent_set_workspace_extension_override",
      "agent_probe_external_mcp",
      "agent_import_local_skill",
      "agent_sync_skill",
      "agent_uninstall_skill",
      "agent_search_remote_skills",
      "agent_install_remote_skill",
    ]);
  });

  test("delegates extension facade entry points through scoped test transports", async () => {
    installTestTransports({
      shell: {
        listExternalMcpServers: async () => [],
        createExternalMcpServer: async (input) => ({
          id: "github",
          name: input.name,
          enabled: input.enabled ?? true,
          transport: {
            type: "stdio",
            command: "npx",
            args: [],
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
            env: [],
          },
        }),
        deleteExternalMcpServer: async () => {},
        startExternalMcpOAuthLogin: async () => "signed_in",
        cancelExternalMcpOAuthLogin: async () => true,
        signOutExternalMcpOAuth: async () => {},
      },
      agent: {
        getWorkspaceExtensions: async () => ({
          workspaceId: "ws-1",
          executionRoot: "/repo",
          isManagedWorktree: false,
          providerInstanceId: "claude",
          activeProvider: null,
          providerSupportsExternalMcp: true,
          rules: [],
          rulesTruncated: false,
          skills: [],
          skillsTruncated: false,
          mcpServers: [],
          workspaceMcpTruncated: false,
          diagnostics: [],
          failedMcpCount: 0,
        }),
        setWorkspaceExtensionOverride: async (req) => ({
          workspaceId: req.workspaceId,
          extensionKind: req.extensionKind,
          extensionKey: req.extensionKey,
          isEnabled: req.isEnabled,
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
        importLocalSkill: async (req) => ({
          status: "applied",
          skillSlug: "deploy",
          skillName: "deploy",
          scope: req.scope,
          canonicalPath: ".agents/skills/deploy",
          syncedTargets: [],
          conflicts: [],
        }),
        syncSkill: async (req) => ({
          status: "applied",
          skillSlug: req.skillSlug,
          skillName: req.skillSlug,
          scope: req.scope,
          canonicalPath: `.agents/skills/${req.skillSlug}`,
          syncedTargets: [],
          conflicts: [],
        }),
        uninstallSkill: async (req) => ({
          status: "applied",
          skillSlug: req.skillSlug,
          scope: req.scope,
          trashedPath: `.agents/skills/${req.skillSlug}`,
          removedTargets: [],
          skippedTargets: [],
          conflicts: [],
        }),
        searchRemoteSkills: async (req) => ({
          query: req.query,
          items: [
            {
              id: "acme/skills/react-audit",
              skillId: "react-audit",
              name: "React Audit",
              description: "Audit React apps",
              source: "acme/skills",
              subpath: "skills/react-audit",
              installs: 1200,
              url: "https://skills.sh/acme/skills/react-audit",
            },
          ],
          truncated: false,
        }),
        installRemoteSkill: async (req) => ({
          status: "applied",
          skillSlug: "react-audit",
          skillName: "React Audit",
          scope: req.scope,
          canonicalPath: ".agents/skills/react-audit",
          syncedTargets: [],
          conflicts: [],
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
    expect(await startExternalMcpOAuthLogin("github")).toBe("signed_in");
    await cancelExternalMcpOAuthLogin("github");
    await signOutExternalMcpOAuth("github");

    const snap = await getWorkspaceExtensions({ workspaceId: "ws-1" });
    expect(snap.workspaceId).toBe("ws-1");
    const override = await setWorkspaceExtensionOverride({
      workspaceId: "ws-1",
      extensionKind: "mcp_server",
      extensionKey: "repo-mcp",
      isEnabled: false,
    });
    expect(override.isEnabled).toBe(false);
    const probe = await probeExternalMcp({ serverId: "github" });
    expect(probe.toolCount).toBe(2);
    const imported = await importLocalSkill({
      sourcePath: "/skills/deploy",
      scope: "user_global",
    });
    expect(imported.status).toBe("applied");
    const synced = await syncSkill({
      scope: "user_global",
      skillSlug: "deploy",
    });
    expect(synced.skillSlug).toBe("deploy");
    const uninstalled = await uninstallSkill({
      scope: "user_global",
      skillSlug: "deploy",
    });
    expect(uninstalled.status).toBe("applied");
    const searched = await searchRemoteSkills({ query: "react" });
    expect(searched.items).toHaveLength(1);
    const remoteInstalled = await installRemoteSkill({
      source: "acme/skills",
      scope: "user_global",
    });
    expect(remoteInstalled.skillSlug).toBe("react-audit");
  });
});
