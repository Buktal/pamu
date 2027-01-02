/**
 * Behavior tests for the Agent Marketplace, official-channel CLI command guidance,
 * and ACP standard auth command shard.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  ACP_REGISTRY_FETCH_TIMEOUT_MS,
  ACP_REGISTRY_ICON_PREFIX,
  ACP_REGISTRY_MAX_AGENTS,
  ACP_REGISTRY_MAX_BYTES,
  ACP_REGISTRY_URL,
  COMMAND_FAILURE_CODES,
  MARKETPLACE_CACHE_TTL_MS,
  MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS,
  MARKETPLACE_PROBE_MAX_CONCURRENCY,
  MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  authenticateAcpInstance,
  getMarketplaceCommandGuidance,
  listMarketplaceCatalog,
  prepareAcpTerminalAuth,
  refreshMarketplaceAgent,
} from "@/agent/marketplace";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

describe("agent marketplace transport and contracts", () => {
  test("exports marketplace capacity upper bounds and failure codes from Rust single source", () => {
    expect(ACP_REGISTRY_URL).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
    );
    expect(ACP_REGISTRY_ICON_PREFIX).toBe(
      "https://cdn.agentclientprotocol.com/",
    );
    expect(ACP_REGISTRY_MAX_BYTES).toBe(1024 * 1024);
    expect(ACP_REGISTRY_MAX_AGENTS).toBe(512);
    expect(ACP_REGISTRY_FETCH_TIMEOUT_MS).toBe(15_000);
    expect(MARKETPLACE_CACHE_TTL_MS).toBe(10 * 60 * 1_000);
    expect(MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS).toBe(15_000);
    expect(MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS).toBe(10_000);
    expect(MARKETPLACE_PROBE_MAX_CONCURRENCY).toBe(6);
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_registry_unavailable");
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_registry_invalid");
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_agent_not_found");
    expect(COMMAND_FAILURE_CODES).toContain("acp_auth_method_unsupported");
  });

  test("maps all marketplace and ACP auth commands onto their exact Tauri IPC names", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        shell_marketplace_list_catalog: () => ({}),
        shell_marketplace_refresh_agent: () => ({}),
        shell_marketplace_get_command_guidance: () => ({}),
        shell_acp_authenticate_instance: () => ({}),
        shell_acp_prepare_terminal_auth: () => ({}),
      },
    });

    await listMarketplaceCatalog({ forceRefresh: true });
    await refreshMarketplaceAgent("gemini");
    await getMarketplaceCommandGuidance({
      agentId: "gemini",
      action: "install",
    });
    await authenticateAcpInstance({
      instanceId: "acp_gemini",
      methodId: "oauth",
    });
    await prepareAcpTerminalAuth({
      instanceId: "acp_gemini",
      methodId: "cli-login",
    });

    expect(fake.invokes).toEqual([
      {
        command: "shell_marketplace_list_catalog",
        args: { forceRefresh: true },
      },
      {
        command: "shell_marketplace_refresh_agent",
        args: { agentId: "gemini" },
      },
      {
        command: "shell_marketplace_get_command_guidance",
        args: { agentId: "gemini", action: "install" },
      },
      {
        command: "shell_acp_authenticate_instance",
        args: { instanceId: "acp_gemini", methodId: "oauth" },
      },
      {
        command: "shell_acp_prepare_terminal_auth",
        args: { instanceId: "acp_gemini", methodId: "cli-login" },
      },
    ]);
  });

  test("routes public marketplace entry functions through installed test transports", async () => {
    installTestTransports({
      shell: {
        listMarketplaceCatalog: async () => ({
          entries: [],
          registryVersion: "1.0.0",
          fetchedAtMs: 1_700_000_000_000,
          staleOffline: false,
          registryError: null,
          skippedMalformedCount: 0,
          dedupedBuiltinCount: 5,
        }),
        refreshMarketplaceAgent: async (agentId) => ({
          id: agentId,
          origin: "acp_registry",
          providerKind: "acp",
          name: "Gemini CLI",
          description: "Test",
          authors: [],
          license: null,
          website: null,
          repository: null,
          icon: null,
          preferredDistribution: "npx",
          distribution: null,
          versionState: "up_to_date",
          localVersion: "1.0.0",
          latestVersion: "1.0.0",
          binaryPath: "/usr/local/bin/gemini",
          resolvedPath: "/usr/local/bin/gemini",
          hasCliCommand: true,
          brokenReason: null,
          configuredInstanceIds: [],
        }),
        getMarketplaceCommandGuidance: async ({ agentId, action }) => ({
          targetId: agentId,
          displayName: "Gemini CLI",
          action,
          channelKind: "npm_npx",
          templateKind: "registry_npx_install",
          prerequisiteTool: "npm",
          command: "npm install -g @google/gemini-cli",
          docsUrl: "https://github.com/google-gemini/gemini-cli",
        }),
        authenticateAcpInstance: async ({ instanceId }) => ({
          instanceId,
          auth: { status: "authenticated", label: "OAuth", account: null },
        }),
        prepareAcpTerminalAuth: async ({ instanceId, methodId }) => ({
          instanceId,
          methodId,
          command: "gemini",
          args: ["auth", "login"],
          displayCommand: "gemini auth login",
        }),
      },
    });

    const catalog = await listMarketplaceCatalog();
    expect(catalog.registryVersion).toBe("1.0.0");

    const refreshed = await refreshMarketplaceAgent("gemini");
    expect(refreshed.versionState).toBe("up_to_date");

    const guidance = await getMarketplaceCommandGuidance({
      agentId: "gemini",
      action: "install",
    });
    expect(guidance.command).toBe("npm install -g @google/gemini-cli");

    const authResult = await authenticateAcpInstance({
      instanceId: "acp_gemini",
      methodId: "oauth",
    });
    expect(authResult.auth.status).toBe("authenticated");

    const termCmd = await prepareAcpTerminalAuth({
      instanceId: "acp_gemini",
      methodId: "cli-login",
    });
    expect(termCmd.displayCommand).toBe("gemini auth login");
  });
});
