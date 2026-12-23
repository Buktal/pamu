import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { handleBridgeCommand } from "@/commands";
import {
  resolveBridgeSettingSources,
  resolveClaudeBypassAvailability,
} from "@/policy";
import {
  parseBridgeMcpServersObject,
  resolveBridgeRestrictedSettingsPath,
} from "@/query";
import { requireClaudeExecutable, runtime } from "@/state";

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

  test("enforces explicit non-empty pathToClaudeCodeExecutable on every SDK query call", () => {
    expect(() => requireClaudeExecutable(undefined)).toThrow(
      /Missing explicit Claude executable path/,
    );
    expect(() => requireClaudeExecutable("")).toThrow(
      /Missing explicit Claude executable path/,
    );
    expect(() => requireClaudeExecutable("   \t\n  ")).toThrow(
      /Missing explicit Claude executable path/,
    );
    expect(requireClaudeExecutable(" /usr/local/bin/claude ")).toBe(
      "/usr/local/bin/claude",
    );

    // Every `query({...})` call under `packages/claude-bridge/src/` must pass explicit `pathToClaudeCodeExecutable`.
    const srcRoot = resolve(import.meta.dir, "..", "src");
    const tsFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts")) {
          tsFiles.push(full);
        }
      }
    };
    walk(srcRoot);

    let totalQueryCalls = 0;
    for (const file of tsFiles) {
      const source = readFileSync(file, "utf8");
      const matches = [...source.matchAll(/\bquery\s*\(\s*\{/g)];
      for (const match of matches) {
        totalQueryCalls += 1;
        const snippet = source.slice(
          match.index ?? 0,
          (match.index ?? 0) + 600,
        );
        expect(snippet).toContain("pathToClaudeCodeExecutable:");
      }
    }
    expect(totalQueryCalls).toBeGreaterThanOrEqual(2);
  });

  test("gates workspace settings bypass reads on PAMU_CLAUDE_SETTING_SOURCES", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "pamu-claude-trust-"));
    const configDir = join(tempRoot, "user-config");
    const workspaceDir = join(tempRoot, "workspace");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(workspaceDir, ".claude"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".claude", "settings.json"),
      JSON.stringify({
        permissions: { disableBypassPermissionsMode: "disable" },
      }),
    );
    writeFileSync(
      join(workspaceDir, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { disableAutoMode: "disable" } }),
    );

    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    const prevSources = process.env.PAMU_CLAUDE_SETTING_SOURCES;
    const prevDisableBypass = process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;

    try {
      delete process.env.PAMU_CLAUDE_SETTING_SOURCES;
      expect(await resolveClaudeBypassAvailability(workspaceDir)).toEqual({
        bypassDisabled: false,
        autoDisabled: false,
      });

      process.env.PAMU_CLAUDE_SETTING_SOURCES = "user";
      expect(await resolveClaudeBypassAvailability(workspaceDir)).toEqual({
        bypassDisabled: false,
        autoDisabled: false,
      });

      process.env.PAMU_CLAUDE_SETTING_SOURCES = "user,project";
      expect(await resolveClaudeBypassAvailability(workspaceDir)).toEqual({
        bypassDisabled: true,
        autoDisabled: false,
      });

      process.env.PAMU_CLAUDE_SETTING_SOURCES = "user,project,local";
      expect(await resolveClaudeBypassAvailability(workspaceDir)).toEqual({
        bypassDisabled: true,
        autoDisabled: true,
      });
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
      if (prevSources === undefined)
        delete process.env.PAMU_CLAUDE_SETTING_SOURCES;
      else process.env.PAMU_CLAUDE_SETTING_SOURCES = prevSources;
      if (prevDisableBypass === undefined)
        delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;
      else process.env.PAMU_CLAUDE_DISABLE_BYPASS = prevDisableBypass;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
