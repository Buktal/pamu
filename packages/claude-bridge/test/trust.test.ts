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
import { parseBridgeControlCommand } from "@/commands";
import {
  resolveBridgeRestrictedSettingsPath,
  resolveBridgeSettingSources,
  resolveClaudeBypassAvailability,
  resolveClaudeQueryPolicy,
} from "@/policy";
import { ClaudeBridgeSession } from "@/session";
import { type BridgeEvent, requireClaudeExecutable } from "@/state";
import { ClaudeSubagentTracker } from "@/subagents";
import {
  createCanUseTool,
  type InteractionHostContext,
} from "@/turn/interactions";
import { createTurn } from "@/turn/turns";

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

  test("validates native Claude SDK mcpServers objects via initSession Zod schema across stdio, http, and sse", () => {
    const valid = parseBridgeControlCommand(
      JSON.stringify({
        type: "initSession",
        mcpServers: {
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
          events: {
            type: "sse",
            url: "https://mcp.example.com/sse",
          },
        },
      }),
    );
    expect(valid).toEqual({
      type: "initSession",
      mcpServers: {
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
        events: {
          type: "sse",
          url: "https://mcp.example.com/sse",
        },
      },
    });
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({
          type: "initSession",
          mcpServers: { bad: { type: "websocket", url: "wss://x" } },
        }),
      ),
    ).toThrow(/mcpServers/);
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({
          type: "initSession",
          mcpServers: { "   ": { type: "stdio", command: "npx" } },
        }),
      ),
    ).toThrow(/mcpServers/);
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({ type: "initSession", mcpServers: [] }),
      ),
    ).toThrow(/mcpServers/);
  });

  test("hydrates execution settings and mcpServers via initSession command without touching process.env", async () => {
    const events: BridgeEvent[] = [];
    let capturedOptions: Record<string, unknown> | undefined;
    const bridgeSession = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (event) => events.push(event),
      queryFn: (params) => {
        capturedOptions = (params.options ?? {}) as Record<string, unknown>;
        return {
          setModel: async () => {},
          stopTask: async () => {},
          supportedModels: async () => [],
          supportedCommands: async () => [],
          async *[Symbol.asyncIterator]() {
            yield {
              type: "system",
              subtype: "init",
              session_id: "sess-init",
              apiKeySource: "user",
              claude_code_version: "1.0.0",
              cwd: "/tmp",
              tools: [],
              mcp_servers: [],
              model: "claude-opus-4-6",
              permissionMode: "acceptEdits",
              slash_commands: [],
              output_style: "default",
              skills: [],
              plugins: [],
              uuid: "00000000-0000-0000-0000-000000000001",
            };
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              duration_ms: 1,
              duration_api_ms: 1,
              num_turns: 1,
              result: "ok",
              total_cost_usd: 0,
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
              modelUsage: {},
              permission_denials: [],
              stop_reason: null,
              session_id: "sess-init",
              uuid: "00000000-0000-0000-0000-000000000002",
            } as never;
          },
        };
      },
    });
    try {
      await bridgeSession.handleCommand({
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
      await bridgeSession.handleCommand({
        type: "start",
        turnId: "turn-init-1",
        input: {
          prompt: "hello",
          attachments: [],
          references: [],
          skills: [],
          handoffContext: null,
          permissionMode: "auto_edit",
          modelId: "claude-opus-4-6",
          reasoningEffort: "high",
        },
      });
      await bridgeSession.close();
      expect(capturedOptions?.permissionMode).toBe("acceptEdits");
      expect(capturedOptions?.model).toBe("claude-opus-4-6");
      expect(capturedOptions?.effort).toBe("high");
      expect(capturedOptions?.mcpServers).toEqual({
        local: {
          type: "stdio",
          command: "npx",
          args: ["demo"],
          env: { SECRET: "s_123" },
        },
      });
    } finally {
      await bridgeSession.close();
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

  test("enforces fail-closed workspace bypass/auto disable flags even when settingSources stays user-only", async () => {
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
    delete process.env.PAMU_CLAUDE_SETTING_SOURCES;

    try {
      expect(resolveBridgeSettingSources()).toEqual(["user"]);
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

  test("honors top-level bypass/auto disable flags even when nested permissions field is null or malformed", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "pamu-claude-trust-top-"));
    const configDir = join(tempRoot, "user-config");
    const workspaceDir = join(tempRoot, "workspace");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(workspaceDir, ".claude"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".claude", "settings.json"),
      JSON.stringify({
        disableBypassPermissionsMode: "disable",
        permissions: null,
      }),
    );
    writeFileSync(
      join(workspaceDir, ".claude", "settings.local.json"),
      JSON.stringify({
        disableAutoMode: true,
        permissions: "invalid",
      }),
    );

    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    const prevSources = process.env.PAMU_CLAUDE_SETTING_SOURCES;
    const prevDisableBypass = process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    delete process.env.PAMU_CLAUDE_SETTING_SOURCES;

    try {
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

  test("defaults policy to ask and uses native plan mode with explicit denial in read_only", async () => {
    const defaultPolicy = await resolveClaudeQueryPolicy(
      {
        prompt: "hi",
        attachments: [],
        references: [],
        skills: [],
        handoffContext: null,
        permissionMode: undefined as unknown as "ask",
        modelId: null,
        reasoningEffort: null,
      },
      process.cwd(),
    );
    expect(defaultPolicy.mode).toBe("ask");
    expect(defaultPolicy.sdkPermissionMode).toBe("default");
    expect(defaultPolicy.readOnly).toBe(false);

    const readOnlyPolicy = await resolveClaudeQueryPolicy(
      {
        prompt: "write html",
        attachments: [],
        references: [],
        skills: [],
        handoffContext: null,
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      },
      process.cwd(),
    );
    expect(readOnlyPolicy.mode).toBe("read_only");
    expect(readOnlyPolicy.sdkPermissionMode).toBe("plan");
    expect(readOnlyPolicy.readOnly).toBe(true);
    expect("tools" in readOnlyPolicy).toBe(false);
    expect("allowedTools" in readOnlyPolicy).toBe(false);
    expect("disallowedTools" in readOnlyPolicy).toBe(false);

    const events: BridgeEvent[] = [];
    const emit = (event: BridgeEvent) => events.push(event);
    const markStarted = (turn: ReturnType<typeof createTurn>) => {
      if (!turn.started) {
        turn.started = true;
        emit({ type: "turnStarted", turnId: turn.id });
      }
    };
    const ctx: InteractionHostContext = {
      active: createTurn("turn-ro-test"),
      activePermissionMode: "read_only",
      closing: false,
      subagents: new ClaudeSubagentTracker({
        emit,
        markStarted,
        getSessionId: () => undefined,
        getCwd: () => process.cwd(),
      }),
      requests: new Map(),
      emit,
      markStarted,
    };
    const canUseTool = createCanUseTool(ctx);
    const signal = new AbortController().signal;
    const opts = { signal, toolUseID: "tu-1", requestId: "req-1" };
    const readResult = await canUseTool("Read", { file_path: "a.ts" }, opts);
    expect(readResult?.behavior).toBe("allow");
    const lspResult = await canUseTool("LSP", { operation: "hover" }, opts);
    expect(lspResult?.behavior).toBe("allow");

    for (const blockedTool of [
      "Write",
      "Bash",
      "ExitPlanMode",
      "mcp__dbx__create_table",
    ]) {
      const result = await canUseTool(blockedTool, { file_path: "a.ts" }, opts);
      expect(result?.behavior).toBe("deny");
      if (result?.behavior === "deny") {
        expect(result.message).toContain("只读权限模式");
      }
    }
    expect(events.some((ev) => ev.type === "interactionOpened")).toBe(false);

    // Out-of-workspace `blockedPath` reads must not auto-allow in `read_only` mode.
    const escapedRead = await canUseTool(
      "Read",
      { file_path: "/etc/passwd" },
      { ...opts, signal: AbortSignal.abort(), blockedPath: "/etc/passwd" },
    );
    expect(escapedRead?.behavior).toBe("deny");
    // External WebFetch must also fall through to interactive approval instead of auto-allow.
    const webFetch = await canUseTool(
      "WebFetch",
      { url: "https://example.com" },
      { ...opts, signal: AbortSignal.abort() },
    );
    expect(webFetch?.behavior).toBe("deny");
    // Confirm an aborted prompt path denies without silently returning allow.
    expect(events.filter((ev) => ev.type === "interactionOpened").length).toBe(
      0,
    );
  });
});
