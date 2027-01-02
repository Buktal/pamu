import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

// ACP v1 fixture: the process holds one session; the prompt text selects the script.
// approve: text stream -> tool permission (allow_once/reject) -> choice permission (Red/Blue)
// -> turn completed. interrupt: stream text, await cancellation, and finish with cancelled
// once session/cancel arrives. resume: complete immediately after resuming the session.
// crash / crash-approval: the process exits mid-turn or while awaiting approval.

const SUPPORTS_RESUME = !process.argv.includes("--no-resume");
const SUPPORTS_LOAD = SUPPORTS_RESUME && !process.argv.includes("--no-load");
const SUPPORTS_CONFIG = !process.argv.includes("--no-config");
const SUPPORTS_MODES = !process.argv.includes("--no-modes");
const SUPPORTS_COMMANDS = !process.argv.includes("--no-commands");
const SUPPORTS_COMPACT = process.argv.includes("--with-compact");
const SUPPORTS_FORK = process.argv.includes("--with-fork");
const SUPPORTS_LIST = process.argv.includes("--with-list");
const REJECT_MODE = process.argv.includes("--reject-mode");
const REJECT_MODEL = process.argv.includes("--reject-model");
const REJECT_THOUGHT = process.argv.includes("--reject-thought");
const DELAY_MODEL = process.argv.includes("--delay-model");
const WITH_NON_THINKING = process.argv.includes("--with-non-thinking");
const ECHO_COMPACT_STATE = process.argv.includes("--echo-compact-state");
const RECORD_INIT_ARG = process.argv.find((arg) => arg.startsWith("--record-init="));
const RECORD_INIT_PATH = RECORD_INIT_ARG ? RECORD_INIT_ARG.slice("--record-init=".length) : null;

const CAPABILITIES = {
  loadSession: SUPPORTS_LOAD,
  promptCapabilities: {
    image: process.argv.includes("--image-cap"),
  },
  mcpCapabilities: {},
  sessionCapabilities: {
    ...(SUPPORTS_RESUME ? { resume: {} } : {}),
    ...(SUPPORTS_FORK ? { fork: {} } : {}),
    ...(SUPPORTS_LIST ? { list: {} } : {}),
  },
  auth: {},
};

let currentModel = "gemini-2.5-pro";
let currentThought = "medium";

function buildConfigOptions() {
  const options = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro", description: "High capability model" },
        { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash", description: "Fast multimodal model" },
        ...(WITH_NON_THINKING
          ? [{ value: "gemini-2.0-flash-lite", name: "Gemini 2.0 Flash Lite", description: "Non-thinking model" }]
          : []),
      ],
    },
  ];
  if (currentModel !== "gemini-2.0-flash-lite") {
    options.push({
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: currentThought,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    });
  }
  return options;
}

function buildSessionSetupPayload(base = {}) {
  const payload = { ...base };
  if (SUPPORTS_MODES) {
    payload.modes = {
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
      ],
      currentModeId: currentMode,
    };
  }
  if (SUPPORTS_CONFIG) {
    payload.configOptions = buildConfigOptions();
  }
  return payload;
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

let session = null;
let currentMode = "default";
let authenticatedMethodId = null;
let lastInitializeParams = null;
let lastMcpServers = [];
let cancelled = null;
let cancellers = [];

function cancelledOnce() {
  return cancelled ? Promise.resolve() : new Promise((resolve) => cancellers.push(resolve));
}

function update(change) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: change } });
}

function sendAvailableCommands() {
  if (!SUPPORTS_COMMANDS) {
    return;
  }
  const availableCommands = [
    { name: "plan", description: "Create a plan", input: { hint: "<goal>" } },
    { name: "review", description: "Review workspace diff" },
  ];
  if (SUPPORTS_COMPACT) {
    availableCommands.push({
      name: "compact",
      description: "Compact conversation context",
      input: { hint: "[instructions]" },
    });
  }
  update({
    sessionUpdate: "available_commands_update",
    availableCommands,
  });
}

function chunk(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function thought(text) {
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

function emitStructuredScenario(id) {
  thought("Planning ");
  thought("ACP steps.");

  update({
    sessionUpdate: "plan",
    entries: [
      { content: "Read config", priority: "high", status: "completed" },
      { content: "Run tests", priority: "medium", status: "in_progress" },
      { content: "Report status", priority: "low", status: "pending" },
    ],
  });

  // Command execution: tool_call -> cumulative tool_call_update output -> completed.
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-cmd-ok",
    title: "Run tests",
    kind: "execute",
    status: "in_progress",
    rawInput: { CommandLine: "bun test" },
  });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "acp-cmd-ok",
    status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: "line 1\n" } }],
  });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "acp-cmd-ok",
    status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: "line 1\nline 2\n" } }],
  });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "acp-cmd-ok",
    status: "completed",
    rawOutput: { exitCode: 0, combinedOutput: "line 1\nline 2\n" },
  });

  // Failing command.
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-cmd-fail",
    title: "Lint code",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "eslint ." },
  });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "acp-cmd-fail",
    status: "failed",
    rawOutput: { exitCode: 1, stderr: "boom" },
  });

  // FileRead, FileChange (with Diff), Search, Web, and proxied MCP.
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-read-1",
    title: "Read Cargo.toml",
    name: "read_file",
    kind: "read",
    status: "completed",
    locations: [{ path: "/workspace/Cargo.toml", line: 1 }],
    content: [{ type: "content", content: { type: "text", text: "[workspace]" } }],
  });
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-edit-1",
    title: "Edit main.rs",
    kind: "edit",
    status: "completed",
    content: [{ type: "diff", path: "/workspace/src/main.rs", oldText: "a", newText: "b" }],
  });
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-search-1",
    title: "Find ToolKind",
    kind: "search",
    status: "completed",
    rawOutput: { matches: 3 },
  });
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-web-1",
    title: "Fetch docs",
    kind: "fetch",
    status: "completed",
    rawOutput: "Docs body",
  });
  update({
    sessionUpdate: "tool_call",
    toolCallId: "acp-mcp-1",
    title: "MCP Tool get_issue",
    kind: "execute",
    status: "completed",
    rawInput: { ServerName: "linear", ToolName: "get_issue", Arguments: { id: "PAMU-24" } },
    rawOutput: { issue: "PAMU-24" },
  });

  chunk("ACP structured done.");
  return result(id, { stopReason: "end_turn" });
}

function askPermission(toolCall, options) {
  const id = randomUUID();
  return new Promise((resolve) => {
    cancellers.push(() => resolve({ outcome: { outcome: "cancelled" } }));
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: { sessionId: session, toolCall, options },
    });
    answers.set(id, resolve);
  });
}

function askElicitation(params) {
  const id = randomUUID();
  return new Promise((resolve) => {
    cancellers.push(() => resolve({ action: "cancel" }));
    send({
      jsonrpc: "2.0",
      id,
      method: "elicitation/create",
      params,
    });
    answers.set(id, resolve);
  });
}

const answers = new Map();

const WRITE_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];
const COLOR_OPTIONS = [
  { optionId: "red", name: "Red", kind: "allow_once" },
  { optionId: "blue", name: "Blue", kind: "allow_once" },
];

async function runPrompt(id, text) {
  try {
    if (text === "crash") {
      chunk("half");
      process.exit(1);
    }
    if (text === "crash-stderr-secret") {
      chunk("before-stderr-crash");
      process.stderr.write(
        "acp-crash-marker Authorization: Bearer tok-acp-secret-999 sk-ant-api03-abcdefghijklmnop123456\n",
        () => process.exit(2),
      );
      return;
    }
    if (text === "oversized-line") {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "z".repeat(4 * 1024 * 1024 + 64) } });
      return;
    }
    if (text === "crash-approval") {
      chunk("working");
      send({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "session/request_permission",
        params: {
          sessionId: session,
          toolCall: { toolCallId: "doom", title: "Write file", kind: "edit", rawInput: { file_path: "fixture.txt" } },
          options: WRITE_OPTIONS,
        },
      });
      process.exit(1);
    }
    if (text === "approve") {
      const first = await askPermission(
        { toolCallId: "write-1", title: "Write file", kind: "edit", rawInput: { file_path: "fixture.txt" } },
        WRITE_OPTIONS,
      );
      if (first.outcome.outcome !== "selected") {
        return result(id, { stopReason: "cancelled" });
      }
      const second = await askPermission(
        { toolCallId: "pick-1", title: "Which fixture?", kind: "other", rawInput: { question: "Which fixture?" } },
        COLOR_OPTIONS,
      );
      if (second.outcome.outcome !== "selected") {
        return result(id, { stopReason: "cancelled" });
      }
      chunk(second.outcome.optionId);
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "perm-read") {
      const res = await askPermission(
        { toolCallId: "read-1", title: "Read file", kind: "read", locations: [{ path: "Cargo.toml" }] },
        WRITE_OPTIONS,
      );
      chunk(JSON.stringify({ outcome: res.outcome, mode: currentMode }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "perm-edit-in") {
      const res = await askPermission(
        { toolCallId: "edit-in", title: "Edit inside", kind: "edit", locations: [{ path: "inside.txt" }] },
        WRITE_OPTIONS,
      );
      chunk(JSON.stringify({ outcome: res.outcome, mode: currentMode }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "perm-edit-out") {
      const res = await askPermission(
        { toolCallId: "edit-out", title: "Edit outside", kind: "edit", locations: [{ path: "../outside.txt" }] },
        WRITE_OPTIONS,
      );
      chunk(JSON.stringify({ outcome: res.outcome, mode: currentMode }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "perm-exec") {
      const res = await askPermission(
        { toolCallId: "exec-1", title: "Run shell", kind: "execute", rawInput: { command: "echo hi" } },
        WRITE_OPTIONS,
      );
      chunk(JSON.stringify({ outcome: res.outcome, mode: currentMode }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "interrupt") {
      chunk("working");
      await cancelledOnce();
      return result(id, { stopReason: "cancelled" });
    }
    if (text === "structured") {
      return emitStructuredScenario(id);
    }
    if (text === "fail") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Authentication required" },
      });
      return;
    }
    if (text === "elicit-form") {
      const formRes = await askElicitation({
        sessionId: session,
        mode: "form",
        message: "Configure deployment",
        requestedSchema: {
          type: "object",
          title: "Deployment Form",
          _meta: { fieldOrder: ["target_env", "features", "notes", "confirm"] },
          required: ["target_env", "notes"],
          properties: {
            confirm: { type: "boolean", title: "Proceed?" },
            features: {
              type: "array",
              title: "Enabled features",
              minItems: 1,
              items: {
                anyOf: [
                  { const: "metrics", title: "Metrics" },
                  { const: "tracing", title: "Tracing" },
                ],
              },
            },
            notes: { type: "string", title: "Release notes" },
            target_env: {
              type: "string",
              title: "Environment",
              oneOf: [
                { const: "prod", title: "Production" },
                { const: "staging", title: "Staging" },
              ],
            },
          },
        },
      });
      chunk(JSON.stringify(formRes));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "elicit-url") {
      const urlRes = await askElicitation({
        sessionId: session,
        mode: "url",
        elicitationId: "elic-url-1",
        url: "https://example.com/auth",
        message: "Open browser",
      });
      chunk(JSON.stringify(urlRes));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "elicit-url-bad") {
      const urlRes = await askElicitation({
        sessionId: session,
        mode: "url",
        elicitationId: "elic-url-bad",
        url: "javascript:alert(1)",
        message: "Unsafe link",
      });
      chunk(JSON.stringify(urlRes));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "inspect-mcp-servers") {
      chunk(JSON.stringify({ mcpServers: lastMcpServers }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "call-stdio-pamu-mcp") {
      const target = lastMcpServers.find((srv) => srv && srv.name === "pamu" && typeof srv.command === "string");
      if (!target) {
        chunk(JSON.stringify({ error: "missing stdio pamu mcp server", mcpServers: lastMcpServers }));
        return result(id, { stopReason: "end_turn" });
      }
      const env = { ...process.env };
      if (Array.isArray(target.env)) {
        for (const item of target.env) {
          if (item && typeof item.name === "string" && typeof item.value === "string") {
            env[item.name] = item.value;
          }
        }
      }
      const outcome = await new Promise((resolveCall, rejectCall) => {
        const isWinBatch =
          process.platform === "win32" && /\.(cmd|bat)$/i.test(target.command);
        const spawnCmd = isWinBatch ? process.env.ComSpec || "cmd.exe" : target.command;
        const spawnArgs = isWinBatch
          ? ["/d", "/c", target.command, ...(target.args ?? [])]
          : (target.args ?? []);
        const child = spawn(spawnCmd, spawnArgs, {
          stdio: ["pipe", "pipe", "pipe"],
          env,
          windowsHide: true,
        });
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        const responses = [];
        rl.on("line", (line) => {
          if (!line.trim()) return;
          responses.push(JSON.parse(line));
          if (responses.length === 1) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
          } else if (responses.length === 2) {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "pamu_list_agents", arguments: {} },
              }) + "\n",
            );
          } else if (responses.length >= 3) {
            child.kill();
            resolveCall({ init: responses[0], list: responses[1], call: responses[2] });
          }
        });
        child.once("error", rejectCall);
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "acp-fixture", version: "1.0.0" },
            },
          }) + "\n",
        );
      });
      chunk(JSON.stringify(outcome));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "inspect-init") {
      chunk(JSON.stringify(lastInitializeParams));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "inspect-config") {
      chunk(JSON.stringify({ model: currentModel, thought: currentThought, mode: currentMode }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "inspect-env") {
      chunk(JSON.stringify({ tag: process.env.ACP_TEST_TAG ?? null, argv: process.argv.slice(2) }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "inspect-auth") {
      chunk(JSON.stringify({ authMethodId: authenticatedMethodId }));
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "/compact" || text.startsWith("/compact ")) {
      const instructions = text.slice("/compact".length).trim();
      if (ECHO_COMPACT_STATE) {
        chunk(JSON.stringify({ model: currentModel, thought: currentThought, mode: currentMode, instructions }));
      } else {
        chunk(instructions ? `acp-compacted:${instructions}` : "acp-compacted:default");
      }
      return result(id, { stopReason: "end_turn" });
    }
    if (text.startsWith("/")) {
      chunk(`VERBATIM:${text}`);
      return result(id, { stopReason: "end_turn" });
    }
    chunk(text === "resume" ? "resumed" : `echo ${text}`);
    result(id, { stopReason: "end_turn" });
  } catch {
    // stdin closed; nothing to answer
  }
}

if (process.argv.includes("--version")) {
  console.log("1.0.0 (ACP fixture)");
} else {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.id !== undefined && message.method !== undefined) {
      switch (message.method) {
        case "initialize":
          lastInitializeParams = message.params ?? null;
          if (RECORD_INIT_PATH) {
            writeFileSync(RECORD_INIT_PATH, JSON.stringify(lastInitializeParams ?? {}));
          }
          result(message.id, {
            protocolVersion: 1,
            agentCapabilities: CAPABILITIES,
            authMethods: [{ id: "oauth-token", name: "OAuth Token" }],
            agentInfo: { name: "acp-fixture", version: "1.0.0" },
          });
          break;
        case "authenticate":
          authenticatedMethodId = message.params?.methodId ?? null;
          result(message.id, {});
          break;
        case "session/new": {
          session = randomUUID();
          currentMode = "default";
          currentModel = "gemini-2.5-pro";
          currentThought = "medium";
          lastMcpServers = Array.isArray(message.params?.mcpServers) ? message.params.mcpServers : [];
          result(message.id, buildSessionSetupPayload({ sessionId: session }));
          sendAvailableCommands();
          break;
        }
        case "session/set_mode":
          if (REJECT_MODE) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "mode rejected by fixture" },
            });
            break;
          }
          currentMode = message.params.modeId;
          result(message.id, {});
          break;
        case "session/set_config_option":
          if (message.params.configId === "model" && DELAY_MODEL) {
            setTimeout(() => {
              result(message.id, { configOptions: buildConfigOptions() });
            }, 16500);
            break;
          }
          if (message.params.configId === "model" && REJECT_MODEL) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "model rejected by fixture" },
            });
            break;
          }
          if (message.params.configId === "thought_level" && REJECT_THOUGHT) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "thought rejected by fixture" },
            });
            break;
          }
          if (message.params.configId === "model") {
            currentModel = message.params.value;
          } else if (message.params.configId === "thought_level") {
            currentThought = message.params.value;
          }
          result(message.id, { configOptions: buildConfigOptions() });
          break;
        case "session/resume":
          session = message.params.sessionId;
          result(message.id, buildSessionSetupPayload());
          sendAvailableCommands();
          break;
        case "session/list":
          if (!SUPPORTS_LIST) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found: session/list" },
            });
          } else {
            const cwd = message.params?.cwd ?? process.cwd();
            result(message.id, {
              sessions: [
                {
                  sessionId: "acp-native-1",
                  cwd,
                  title: "ACP Architecture Review",
                  updatedAt: "2026-04-01T12:00:00Z",
                },
              ],
              nextCursor: "acp-page-2",
            });
          }
          break;
        case "session/load": {
          session = message.params.sessionId;
          if (!SUPPORTS_LOAD) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found: session/load" },
            });
            break;
          }
          // Replay history notifications cleanly before completing session/load.
          update({
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "Explain ACP replay" },
          });
          update({
            sessionUpdate: "tool_call",
            toolCallId: "replay-tool-1",
            title: "Read spec.md",
            kind: "read",
            status: "completed",
          });
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ACP replays prior turns via session/update." },
          });
          result(message.id, buildSessionSetupPayload());
          sendAvailableCommands();
          break;
        }
        case "session/fork":
          if (!SUPPORTS_FORK) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found: session/fork" },
            });
          } else {
            const sourceId = message.params.sessionId;
            session = `${sourceId}-forked`;
            result(message.id, { sessionId: session });
          }
          break;
        case "session/prompt": {
          const blocks = message.params.prompt ?? [];
          const text = blocks
            .map((block) => block?.text ?? "")
            .join("");
          cancelled = false;
          if (text.startsWith("/inspect-attachments")) {
            chunk(
              JSON.stringify({
                blocks: blocks.map((block) => ({
                  type: block.type,
                  text: block.type === "text" ? block.text : null,
                  mimeType: block.type === "image" ? block.mimeType : null,
                  dataLen: block.type === "image" ? (block.data?.length ?? 0) : 0,
                })),
              }),
            );
            result(message.id, { stopReason: "end_turn" });
            break;
          }
          runPrompt(message.id, text);
          break;
        }
        default:
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
      }
    } else if (message.method === "session/cancel") {
      cancelled = true;
      cancellers.splice(0).forEach((resolve) => resolve());
    } else if (message.id !== undefined && message.result !== undefined) {
      answers.get(message.id)?.(message.result);
    }
  }
}
