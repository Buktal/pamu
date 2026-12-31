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
import type { InteractionRequest } from "@pamu/contracts";
import { parseBridgeControlCommand } from "@/commands";
import {
  resolveBridgeRestrictedSettingsPath,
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

describe("Claude bridge restricted settings and permissions", () => {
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

  test("enforces fail-closed workspace bypass/auto disable flags", async () => {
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
    const prevDisableBypass = process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;

    try {
      expect(await resolveClaudeBypassAvailability(workspaceDir)).toEqual({
        bypassDisabled: true,
        autoDisabled: true,
      });
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
      if (prevDisableBypass === undefined)
        delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;
      else process.env.PAMU_CLAUDE_DISABLE_BYPASS = prevDisableBypass;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("honors valid top-level disableAutoMode and skips malformed settings files without fail-closing", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "pamu-claude-trust-top-"));
    const configDir = join(tempRoot, "user-config");
    const validWorkspace = join(tempRoot, "valid-workspace");
    const malformedWorkspace = join(tempRoot, "malformed-workspace");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(validWorkspace, ".claude"), { recursive: true });
    mkdirSync(join(malformedWorkspace, ".claude"), { recursive: true });
    writeFileSync(
      join(validWorkspace, ".claude", "settings.local.json"),
      JSON.stringify({ disableAutoMode: "disable" }),
    );
    writeFileSync(
      join(malformedWorkspace, ".claude", "settings.json"),
      "{not valid json",
    );
    writeFileSync(
      join(malformedWorkspace, ".claude", "settings.local.json"),
      JSON.stringify({ disableAutoMode: true, permissions: "invalid" }),
    );

    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    const prevDisableBypass = process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;

    try {
      expect(await resolveClaudeBypassAvailability(validWorkspace)).toEqual({
        bypassDisabled: false,
        autoDisabled: true,
      });
      expect(await resolveClaudeBypassAvailability(malformedWorkspace)).toEqual(
        {
          bypassDisabled: false,
          autoDisabled: false,
        },
      );
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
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

  test("hot-switches permissionMode when compatible and gates allow_session strictly on SDK flags", async () => {
    const events: BridgeEvent[] = [];
    const switchedModes: string[] = [];
    let queryCalls = 0;
    const bridgeSession = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (event) => events.push(event),
      queryFn: ({ prompt, options }) => {
        queryCalls += 1;
        const abortSignal = options?.abortController?.signal;
        return {
          setModel: async () => {},
          setPermissionMode: async (mode: string) => {
            switchedModes.push(mode);
          },
          stopTask: async () => {},
          supportedModels: async () => [],
          supportedCommands: async () => [],
          async *[Symbol.asyncIterator]() {
            const iterator = (prompt as AsyncIterable<unknown>)[
              Symbol.asyncIterator
            ]();
            let initialized = false;
            let seq = 0;
            while (!abortSignal?.aborted) {
              const step = await new Promise<IteratorResult<unknown>>(
                (resolve) => {
                  const onAbort = () =>
                    resolve({ value: undefined, done: true });
                  abortSignal?.addEventListener("abort", onAbort, {
                    once: true,
                  });
                  void iterator.next().then(
                    (res) => {
                      abortSignal?.removeEventListener("abort", onAbort);
                      resolve(res);
                    },
                    () => {
                      abortSignal?.removeEventListener("abort", onAbort);
                      resolve({ value: undefined, done: true });
                    },
                  );
                },
              );
              if (step.done) break;
              seq += 1;
              if (!initialized) {
                initialized = true;
                yield {
                  type: "system",
                  subtype: "init",
                  session_id: "sess-hot-mode",
                  apiKeySource: "user",
                  claude_code_version: "1.0.0",
                  cwd: "/tmp",
                  tools: [],
                  mcp_servers: [],
                  model: "claude-opus-4-6",
                  permissionMode: "default",
                  slash_commands: [],
                  output_style: "default",
                  skills: [],
                  plugins: [],
                  uuid: "00000000-0000-0000-0000-000000000010",
                };
              }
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
                session_id: "sess-hot-mode",
                uuid: `00000000-0000-0000-0000-00000000001${seq}`,
              } as never;
            }
          },
        };
      },
    });
    try {
      await bridgeSession.handleCommand({
        type: "start",
        turnId: "turn-hm-1",
        input: {
          prompt: "first",
          attachments: [],
          references: [],
          skills: [],
          handoffContext: null,
          permissionMode: "ask",
          modelId: "claude-opus-4-6",
          reasoningEffort: null,
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      await bridgeSession.handleCommand({
        type: "start",
        turnId: "turn-hm-2",
        input: {
          prompt: "second",
          attachments: [],
          references: [],
          skills: [],
          handoffContext: null,
          permissionMode: "auto_edit",
          modelId: "claude-opus-4-6",
          reasoningEffort: null,
        },
      });
      await bridgeSession.close();
      expect(switchedModes).toEqual(["acceptEdits"]);
      expect(queryCalls).toBe(1);
    } finally {
      await bridgeSession.close();
    }

    // Verify `allow_session` is offered strictly when suggestions exist and neither guard flag is set.
    const emit = (event: BridgeEvent) => events.push(event);
    const markStarted = (turn: ReturnType<typeof createTurn>) => {
      turn.started = true;
    };
    const makeCtx = () => {
      const opened: InteractionRequest[] = [];
      const ctx: InteractionHostContext = {
        active: createTurn("turn-allow-session"),
        activePermissionMode: "ask",
        closing: false,
        subagents: new ClaudeSubagentTracker({
          emit,
          markStarted,
          getSessionId: () => undefined,
          getCwd: () => process.cwd(),
        }),
        requests: new Map(),
        emit: (ev) => {
          if (ev.type === "interactionOpened") {
            opened.push(ev.request);
            const responder = ctx.requests.get(ev.request.id);
            responder?.({ type: "choose", optionId: "allow_session" });
          }
          emit(ev);
        },
        markStarted,
      };
      return { ctx, opened };
    };

    const suggestion = [
      {
        type: "addRules",
        rules: [],
        behavior: "allow",
        destination: "session",
      },
    ] as never;
    const allowed = makeCtx();
    const resAllowed = await createCanUseTool(allowed.ctx)(
      "Bash",
      { command: "echo ok" },
      {
        requestId: "req-1",
        signal: new AbortController().signal,
        toolUseID: "t1",
        suggestions: suggestion,
      },
    );
    expect(
      allowed.opened[0]?.kind === "approval" &&
        allowed.opened[0].options.some((o) => o.id === "allow_session"),
    ).toBe(true);
    expect(
      allowed.opened[0]?.kind === "approval" ? allowed.opened[0].command : null,
    ).toBe("echo ok");
    expect(
      allowed.opened[0]?.kind === "approval"
        ? allowed.opened[0].options.map((o) => o.kind)
        : [],
    ).toEqual(["allowOnce", "allowAlways", "denyOnce"]);
    expect(resAllowed?.behavior).toBe("allow");
    if (resAllowed?.behavior === "allow") {
      expect(resAllowed.updatedPermissions).toEqual(suggestion);
    }

    for (const flags of [
      { suggestions: suggestion, suppressAlwaysAllowRule: true as const },
      { suggestions: suggestion, autoModeUnchecked: true as const },
      { suggestions: [] },
    ]) {
      const blocked = makeCtx();
      const resBlocked = await createCanUseTool(blocked.ctx)(
        "Bash",
        { command: "echo nope" },
        {
          requestId: "req-2",
          signal: new AbortController().signal,
          toolUseID: "t2",
          ...flags,
        },
      );
      expect(
        blocked.opened[0]?.kind === "approval" &&
          blocked.opened[0].options.some((o) => o.id === "allow_session"),
      ).toBe(false);
      expect(resBlocked?.behavior).toBe("deny");
    }
  });

  test("emits permission_downgraded once on policy downgrade and syncs CLI init downgrade onto QueryRun", async () => {
    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 2_000;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const policyEvents: BridgeEvent[] = [];
    const policySession = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      env: {
        ...process.env,
        PAMU_CLAUDE_DISABLE_BYPASS: "1",
      },
      emit: (ev) => policyEvents.push(ev),
      queryFn: () => ({
        setModel: async () => {},
        stopTask: async () => {},
        supportedModels: async () => [],
        supportedCommands: async () => [],
        async *[Symbol.asyncIterator]() {
          yield {
            type: "system",
            subtype: "init",
            session_id: "sess-dg-once",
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
            uuid: "00000000-0000-0000-0000-000000000010",
          };
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            duration_ms: 1,
            duration_api_ms: 1,
            num_turns: 1,
            result: "ok",
            stop_reason: null,
            session_id: "sess-dg-once",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-0000-0000-000000000011",
          } as never;
        },
      }),
    });
    try {
      await policySession.handleCommand({
        type: "start",
        turnId: "t-dg-1",
        input: {
          prompt: "go",
          permissionMode: "full_access",
          modelId: null,
          reasoningEffort: null,
          attachments: [],
          references: [],
          skills: [],
          handoffContext: null,
        },
      });
      await waitFor(
        () => policyEvents.some((ev) => ev.type === "turnFinished"),
        "policySession turn_finished",
      );
      const notices = policyEvents.filter(
        (ev) =>
          ev.type === "notice" && ev.notice.kind === "permission_downgraded",
      );
      expect(notices).toHaveLength(1);
    } finally {
      await policySession.close();
    }

    // CLI-initiated downgrade in system/init must update QueryRun metadata so Turn 2 cannot reuse bypassPermissions.
    const cliEvents: BridgeEvent[] = [];
    const seenModes: string[] = [];
    const setPermissionCalls: string[] = [];
    const cliSession = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      env: { ...process.env },
      emit: (ev) => cliEvents.push(ev),
      queryFn: (params) => {
        const opts = (params.options ?? {}) as Record<string, unknown>;
        seenModes.push(String(opts.permissionMode));
        const queryIndex = seenModes.length;
        return {
          setModel: async () => {},
          setPermissionMode: async (nextMode: string) => {
            setPermissionCalls.push(nextMode);
          },
          stopTask: async () => {},
          supportedModels: async () => [],
          supportedCommands: async () => [],
          async *[Symbol.asyncIterator]() {
            const promptIter = params.prompt as AsyncIterable<unknown>;
            let turnSeq = 0;
            for await (const _msg of promptIter) {
              turnSeq += 1;
              yield {
                type: "system",
                subtype: "init",
                session_id: `sess-cli-dg-${queryIndex}`,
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
                uuid: `00000000-0000-0000-0000-0000000001${queryIndex}${turnSeq}`,
              };
              yield {
                type: "result",
                subtype: "success",
                is_error: false,
                duration_ms: 1,
                duration_api_ms: 1,
                num_turns: 1,
                result: "ok",
                stop_reason: null,
                session_id: `sess-cli-dg-${queryIndex}`,
                total_cost_usd: 0,
                usage: {
                  input_tokens: 1,
                  output_tokens: 1,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
                modelUsage: {},
                permission_denials: [],
                uuid: `00000000-0000-0000-0000-0000000002${queryIndex}${turnSeq}`,
              } as never;
            }
          },
        };
      },
    });
    try {
      await cliSession.handleCommand({
        type: "start",
        turnId: "t-cli-1",
        input: {
          prompt: "turn 1",
          permissionMode: "full_access",
          modelId: null,
          reasoningEffort: null,
          attachments: [],
          references: [],
          skills: [],
          handoffContext: null,
        },
      });
      await waitFor(
        () => cliEvents.filter((ev) => ev.type === "turnFinished").length >= 1,
        "cliSession turn 1 finished",
      );
      await cliSession.handleCommand({
        type: "start",
        turnId: "t-cli-2",
        input: {
          prompt: "turn 2",
          permissionMode: "full_access",
          modelId: null,
          reasoningEffort: null,
          attachments: [],
          references: [],
          skills: [],
          handoffContext: null,
        },
      });
      await waitFor(
        () => cliEvents.filter((ev) => ev.type === "turnFinished").length >= 2,
        "cliSession turn 2 finished",
      );
      expect(
        cliEvents.filter(
          (ev) =>
            ev.type === "notice" && ev.notice.kind === "permission_downgraded",
        ).length,
      ).toBeGreaterThanOrEqual(1);
      expect(setPermissionCalls).toEqual([]);
      expect(seenModes).toHaveLength(2);
    } finally {
      await cliSession.close();
    }
  });

  test("resolveClaudeBypassAvailability retains at-bound 32 entries and LRU-evicts on the 33rd", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "pamu-bypass-cap-"));
    const configDir = join(tempRoot, "config");
    mkdirSync(configDir, { recursive: true });
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    const prevDisable = process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;
    try {
      const dirs: string[] = [];
      for (let i = 0; i < 33; i += 1) {
        const ws = join(tempRoot, `ws-${i}`);
        mkdirSync(join(ws, ".claude"), { recursive: true });
        writeFileSync(join(ws, ".claude", "settings.json"), JSON.stringify({}));
        dirs.push(ws);
      }
      // Fill exact cap (ws-0..ws-31).
      for (let i = 0; i < 32; i += 1) {
        expect(await resolveClaudeBypassAvailability(dirs[i] ?? "")).toEqual({
          bypassDisabled: false,
          autoDisabled: false,
        });
      }
      // Mutate ws-0 on disk and read it to verify cache hit and promote ws-0 to MRU.
      writeFileSync(
        join(dirs[0] ?? "", ".claude", "settings.json"),
        JSON.stringify({ disableBypassPermissionsMode: "disable" }),
      );
      expect(await resolveClaudeBypassAvailability(dirs[0] ?? "")).toEqual({
        bypassDisabled: false,
        autoDisabled: false,
      });
      // Mutate ws-1 (now LRU) on disk, then insert 33rd entry (ws-32) to evict ws-1 only.
      writeFileSync(
        join(dirs[1] ?? "", ".claude", "settings.json"),
        JSON.stringify({ disableBypassPermissionsMode: "disable" }),
      );
      expect(await resolveClaudeBypassAvailability(dirs[32] ?? "")).toEqual({
        bypassDisabled: false,
        autoDisabled: false,
      });
      expect(await resolveClaudeBypassAvailability(dirs[0] ?? "")).toEqual({
        bypassDisabled: false,
        autoDisabled: false,
      });
      expect(await resolveClaudeBypassAvailability(dirs[1] ?? "")).toEqual({
        bypassDisabled: true,
        autoDisabled: false,
      });
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
      if (prevDisable === undefined)
        delete process.env.PAMU_CLAUDE_DISABLE_BYPASS;
      else process.env.PAMU_CLAUDE_DISABLE_BYPASS = prevDisable;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("round8: forwards typed command metadata for built-in PowerShell approvals", async () => {
    const opened: InteractionRequest[] = [];
    const emit = () => {};
    const markStarted = (turn: ReturnType<typeof createTurn>) => {
      turn.started = true;
    };
    const ctx: InteractionHostContext = {
      active: createTurn("turn-ps-approval"),
      activePermissionMode: "ask",
      closing: false,
      subagents: new ClaudeSubagentTracker({
        emit,
        markStarted,
        getSessionId: () => undefined,
        getCwd: () => process.cwd(),
      }),
      requests: new Map(),
      emit: (ev) => {
        if (ev.type === "interactionOpened") {
          opened.push(ev.request);
          ctx.requests.get(ev.request.id)?.({
            type: "choose",
            optionId: "deny",
          });
        }
      },
      markStarted,
    };
    await createCanUseTool(ctx)(
      "PowerShell",
      { command: "Get-ChildItem" },
      {
        requestId: "req-ps",
        signal: new AbortController().signal,
        toolUseID: "tu-ps",
      },
    );
    expect(opened[0]?.kind).toBe("approval");
    expect(opened[0]?.kind === "approval" ? opened[0].command : null).toBe(
      "Get-ChildItem",
    );
  });
});
