/**
 * Behavior tests for the Agent Marketplace & ACP standard auth command shard,
 * uninstall progress event validation, and marketplace contract constants.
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
  MAX_DETECTED_CLI_LOCATIONS,
  type ProviderInstallProgressEvent,
} from "@pamu/contracts";
import { isProviderInstallProgressEvent } from "@/agent/eventGuards";
import {
  authenticateAcpInstance,
  listMarketplaceCatalog,
  prepareAcpTerminalAuth,
  previewMarketplaceAction,
  refreshMarketplaceAgent,
  startMarketplaceInstall,
  startMarketplaceUninstall,
  startMarketplaceUpgrade,
} from "@/agent/marketplace";
import { createMarketplaceCommands } from "@/agent/tauri/host/marketplaceCommands";
import { createFakeTauriBridge } from "../support/fakeTauriBridge";
import {
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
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
    expect(MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS).toBe(5_000);
    expect(MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS).toBe(10_000);
    expect(MARKETPLACE_PROBE_MAX_CONCURRENCY).toBe(6);
    expect(MAX_DETECTED_CLI_LOCATIONS).toBe(16);
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_registry_unavailable");
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_registry_invalid");
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_agent_not_found");
    expect(COMMAND_FAILURE_CODES).toContain("marketplace_prerequisite_missing");
    expect(COMMAND_FAILURE_CODES).toContain(
      "marketplace_uninstall_unsupported",
    );
    expect(COMMAND_FAILURE_CODES).toContain("acp_auth_method_unsupported");
  });

  test("validates uninstall progress events across the host event guard", () => {
    const event: ProviderInstallProgressEvent = {
      taskId: "uninstall-1",
      driver: "acp",
      targetId: "gemini",
      instanceId: null,
      action: "uninstall",
      stage: "succeeded",
      message: "Uninstalled via npm",
      error: null,
      manualFallback: null,
      refreshedStatus: null,
      postUpgradeConflict: null,
      timestampMs: 1700000000000,
    };
    expect(isProviderInstallProgressEvent(event)).toBe(true);
  });

  test("maps all marketplace and ACP auth commands onto their exact Tauri IPC names", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        marketplace_list_catalog: () => ({}),
        marketplace_refresh_agent: () => ({}),
        marketplace_preview_action: () => ({}),
        marketplace_start_install: () => ({}),
        marketplace_start_upgrade: () => ({}),
        marketplace_start_uninstall: () => ({}),
        acp_authenticate_instance: () => ({}),
        acp_prepare_terminal_auth: () => ({}),
      },
    });
    const shard = createMarketplaceCommands(fake.bridge);

    await shard.listMarketplaceCatalog({ forceRefresh: true });
    await shard.refreshMarketplaceAgent("gemini");
    await shard.previewMarketplaceAction({
      agentId: "gemini",
      action: "install",
    });
    await shard.startMarketplaceInstall({ agentId: "gemini" });
    await shard.startMarketplaceUpgrade({
      agentId: "claude",
      instanceId: "claude",
    });
    await shard.startMarketplaceUninstall({ agentId: "gemini" });
    await shard.authenticateAcpInstance({
      instanceId: "acp_gemini",
      methodId: "oauth",
    });
    await shard.prepareAcpTerminalAuth({
      instanceId: "acp_gemini",
      methodId: "cli-login",
    });

    expect(fake.invokes).toEqual([
      { command: "marketplace_list_catalog", args: { forceRefresh: true } },
      { command: "marketplace_refresh_agent", args: { agentId: "gemini" } },
      {
        command: "marketplace_preview_action",
        args: { agentId: "gemini", action: "install", instanceId: null },
      },
      {
        command: "marketplace_start_install",
        args: { agentId: "gemini", instanceId: null },
      },
      {
        command: "marketplace_start_upgrade",
        args: { agentId: "claude", instanceId: "claude" },
      },
      {
        command: "marketplace_start_uninstall",
        args: { agentId: "gemini", instanceId: null },
      },
      {
        command: "acp_authenticate_instance",
        args: { instanceId: "acp_gemini", methodId: "oauth" },
      },
      {
        command: "acp_prepare_terminal_auth",
        args: { instanceId: "acp_gemini", methodId: "cli-login" },
      },
    ]);
  });

  test("delegates marketplace facade entry points through scoped test transports", async () => {
    installTestTransports({
      shell: {
        listMarketplaceCatalog: async () => ({
          entries: [],
          registryVersion: "1.0.0",
          fetchedAtMs: 1234,
          staleOffline: false,
          registryError: null,
          skippedMalformedCount: 0,
          dedupedBuiltinCount: 5,
        }),
        refreshMarketplaceAgent: async (agentId) => ({
          id: agentId,
          origin: "acp_registry",
          driver: "acp",
          name: "Gemini CLI",
          description: "",
          authors: [],
          license: null,
          website: null,
          repository: null,
          icon: null,
          preferredDistribution: "npx",
          distribution: null,
          versionState: "not_installed",
          localVersion: null,
          latestVersion: "0.5.0",
          binaryPath: null,
          resolvedPath: null,
          source: "not_installed",
          recommendedAction: "install",
          canUninstallAutomatically: false,
          conflicts: {
            hasConflict: false,
            shadowedAfterUpgrade: false,
            locations: [],
            truncated: false,
          },
          brokenReason: null,
          configuredInstanceIds: [],
        }),
        previewMarketplaceAction: async (params) => ({
          targetId: params.agentId,
          displayName: "Gemini CLI",
          action: params.action,
          canExecute: true,
          commandPreview: "npm install -g @google/gemini-cli",
          channelLabel: "npm global",
          environmentNote: "Installs into user global PATH",
          prerequisites: [],
          websiteUrl: null,
          manualGuidance: null,
        }),
        startMarketplaceInstall: async (params) => ({
          taskId: "t1",
          driver: "acp",
          targetId: params.agentId,
          instanceId: null,
          action: "install",
          stage: "running",
          queuePosition: 0,
        }),
        startMarketplaceUpgrade: async (params) => ({
          taskId: "t2",
          driver: "acp",
          targetId: params.agentId,
          instanceId: null,
          action: "upgrade",
          stage: "running",
          queuePosition: 0,
        }),
        startMarketplaceUninstall: async (params) => ({
          taskId: "t3",
          driver: "acp",
          targetId: params.agentId,
          instanceId: null,
          action: "uninstall",
          stage: "running",
          queuePosition: 0,
        }),
        authenticateAcpInstance: async (params) => ({
          instanceId: params.instanceId,
          auth: { status: "authenticated", label: "OAuth", account: null },
        }),
        prepareAcpTerminalAuth: async (params) => ({
          instanceId: params.instanceId,
          methodId: params.methodId,
          command: "gemini",
          args: ["auth", "login"],
          displayCommand: "gemini auth login",
        }),
      },
    });

    const catalog = await listMarketplaceCatalog();
    expect(catalog.dedupedBuiltinCount).toBe(5);
    const refreshed = await refreshMarketplaceAgent("gemini");
    expect(refreshed.id).toBe("gemini");
    const preview = await previewMarketplaceAction({
      agentId: "gemini",
      action: "install",
    });
    expect(preview.commandPreview).toContain("npm install -g");
    expect((await startMarketplaceInstall({ agentId: "gemini" })).taskId).toBe(
      "t1",
    );
    expect((await startMarketplaceUpgrade({ agentId: "gemini" })).taskId).toBe(
      "t2",
    );
    expect(
      (await startMarketplaceUninstall({ agentId: "gemini" })).taskId,
    ).toBe("t3");
    const authRes = await authenticateAcpInstance({
      instanceId: "acp_gemini",
      methodId: "oauth",
    });
    expect(authRes.auth.status).toBe("authenticated");
    const termCmd = await prepareAcpTerminalAuth({
      instanceId: "acp_gemini",
      methodId: "cli",
    });
    expect(termCmd.displayCommand).toBe("gemini auth login");
  });
});
