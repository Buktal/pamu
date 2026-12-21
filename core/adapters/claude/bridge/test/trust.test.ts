import { describe, expect, test } from "bun:test";
import { handleBridgeCommand } from "../src/commands";
import {
  parseBridgeMcpServersObject,
  resolveBridgeRestrictedSettingsPath,
  resolveBridgeSettingSources,
} from "../src/query";
import { runtime } from "../src/state";

// Reads live runtime settings through a call so assertions are not narrowed by earlier assignments.
function readRuntimeSettings() {
  return {
    permissionMode: runtime.activePermissionMode,
    modelId: runtime.activeModelId,
    reasoningEffort: runtime.activeReasoningEffort,
    mcpServers: runtime.mcpServers,
  };
}

describe("Claude bridge untrusted workspace settingSources", () => {
  test("defaults fail-closed to user-only settingSources when env is unset or blank", () => {
    expect(resolveBridgeSettingSources(undefined)).toEqual(["user"]);
    expect(resolveBridgeSettingSources("")).toEqual(["user"]);
    expect(resolveBridgeSettingSources("invalid")).toEqual(["user"]);
  });

  test("honors explicit trusted settingSources and ignores unknown entries", () => {
    expect(resolveBridgeSettingSources("user")).toEqual(["user"]);
    expect(resolveBridgeSettingSources("user,project,local")).toEqual([
      "user",
      "project",
      "local",
    ]);
    expect(resolveBridgeSettingSources("user,unknown,project")).toEqual([
      "user",
      "project",
    ]);
  });

  test("resolves optional restricted settings file path cleanly", () => {
    expect(resolveBridgeRestrictedSettingsPath(undefined)).toBeUndefined();
    expect(resolveBridgeRestrictedSettingsPath("   ")).toBeUndefined();
    expect(
      resolveBridgeRestrictedSettingsPath(" /tmp/pamu-restricted.json "),
    ).toBe("/tmp/pamu-restricted.json");
  });

  test("normalizes native Claude SDK mcpServers objects preserving server names and transports", () => {
    expect(parseBridgeMcpServersObject(undefined)).toBeUndefined();
    expect(parseBridgeMcpServersObject(null)).toBeUndefined();
    expect(parseBridgeMcpServersObject([])).toBeUndefined();
    expect(parseBridgeMcpServersObject({})).toBeUndefined();
    expect(
      parseBridgeMcpServersObject({
        github: {
          type: "stdio",
          command: "npx",
          args: ["-y", "mcp-github"],
          env: { GITHUB_TOKEN: "ghp_secret" },
        },
        linear: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: "Bearer lin_tok" },
        },
      }),
    ).toEqual({
      github: {
        type: "stdio",
        command: "npx",
        args: ["-y", "mcp-github"],
        env: { GITHUB_TOKEN: "ghp_secret" },
      },
      linear: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer lin_tok" },
      },
    });
  });

  test("hydrates execution settings and mcpServers via initSession command without touching process.env", async () => {
    const previousMcp = runtime.mcpServers;
    const previousMode = runtime.activePermissionMode;
    const previousModel = runtime.activeModelId;
    const previousEffort = runtime.activeReasoningEffort;
    runtime.mcpServers = undefined;
    runtime.activePermissionMode = "read_only";
    runtime.activeModelId = null;
    runtime.activeReasoningEffort = null;
    try {
      await handleBridgeCommand({
        type: "initSession",
        permissionMode: "auto_edit",
        modelId: "claude-opus-4-6",
        reasoningEffort: "high",
        mcpServers: {
          local: {
            type: "stdio",
            command: "npx",
            args: ["demo"],
            env: { SECRET: "s_123" },
          },
        },
      });
      expect(readRuntimeSettings()).toEqual({
        permissionMode: "auto_edit",
        modelId: "claude-opus-4-6",
        reasoningEffort: "high",
        mcpServers: {
          local: {
            type: "stdio",
            command: "npx",
            args: ["demo"],
            env: { SECRET: "s_123" },
          },
        },
      });
    } finally {
      runtime.mcpServers = previousMcp;
      runtime.activePermissionMode = previousMode;
      runtime.activeModelId = previousModel;
      runtime.activeReasoningEffort = previousEffort;
    }
  });
});
