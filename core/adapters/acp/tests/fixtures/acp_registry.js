import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

// Minimal ACP v1 protocol fixture exercising registry authentication and turn features:
// - Literal args & env passthrough (echoed in agentInfo.version when --echo-arg-env is passed)
// - Three standard authMethods: agent (oauth-login), terminal (cli-login), env_var (api-key)
// - Unknown session/update extension notification injected mid-turn to verify silent fault tolerance
// - Full approve / cancel / resume round-trip

const ARG_WITH_SPACE = process.argv.find((a) => a.startsWith("--tag=")) ?? "";
const ECHO_MODE = process.argv.includes("--echo-arg-env");
const ADVERTISE_AUTH = process.argv.includes("--advertise-auth");
const MANY_MODELS = process.argv.includes("--many-models");
const MANY_MODEL_COUNT = 34;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

let session = null;
let cancelled = null;
let cancellers = [];

function cancelledOnce() {
  return cancelled
    ? Promise.resolve()
    : new Promise((resolve) => cancellers.push(resolve));
}

function update(change) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: session, update: change },
  });
}

const pending = new Map();
function request(method, params) {
  const id = randomUUID();
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    const version = ECHO_MODE
      ? `2.5.0|${ARG_WITH_SPACE}|${process.env.REGISTRY_TEST_ENV ?? ""}`
      : "2.5.0";
    const authMethods = ADVERTISE_AUTH
      ? [
          {
            id: "oauth-login",
            name: "Browser OAuth",
            description: "Sign in via agent protocol",
          },
          {
            type: "terminal",
            id: "cli-login",
            name: "Interactive CLI Login",
            description: "Run interactive login in terminal",
            args: ["auth", "login"],
          },
          {
            id: "api-key",
            name: "Provider API Key",
            description: "Authenticate using an API key",
            _meta: {
              type: "env_var",
              envVar: "DEMO_ACP_API_KEY",
            },
          },
        ]
      : [];
    result(msg.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        mcpCapabilities: {},
        sessionCapabilities: { resume: {} },
      },
      agentInfo: { name: "registry-fixture", version },
      authMethods,
    });
    return;
  }

  if (msg.method === "authenticate") {
    const methodId = msg.params?.methodId;
    if (methodId === "oauth-login") {
      result(msg.id, {});
    } else {
      error(msg.id, -32001, `unsupported auth method: ${methodId}`);
    }
    return;
  }

  if (msg.method === "session/new") {
    session = randomUUID();
    if (MANY_MODELS) {
      const options = Array.from({ length: MANY_MODEL_COUNT }, (_, i) => ({
        value: `m-${String(i).padStart(2, "0")}`,
        name: `Model ${i}`,
      }));
      result(msg.id, {
        sessionId: session,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "m-00",
            options,
          },
          {
            id: "thought_level",
            name: "Thought Level",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [{ value: "low", name: "Low" }],
          },
        ],
      });
      return;
    }
    result(msg.id, { sessionId: session });
    return;
  }

  if (msg.method === "session/set_config_option" && MANY_MODELS) {
    const selected = msg.params?.value ?? "m-00";
    const options = Array.from({ length: MANY_MODEL_COUNT }, (_, i) => ({
      value: `m-${String(i).padStart(2, "0")}`,
      name: `Model ${i}`,
    }));
    result(msg.id, {
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: selected,
          options,
        },
        {
          id: "thought_level",
          name: "Thought Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [{ value: "high", name: "High" }],
        },
      ],
    });
    return;
  }

  if (msg.method === "session/load" || msg.method === "session/resume") {
    session = msg.params.sessionId;
    result(msg.id, {});
    return;
  }

  if (msg.method === "session/cancel") {
    cancelled = true;
    const list = cancellers;
    cancellers = [];
    for (const fn of list) fn();
    return;
  }

  if (msg.method === "session/prompt") {
    cancelled = false;
    const text = (msg.params?.prompt ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    if (text.includes("token-usage")) {
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "usage-ok" },
      });
      update({
        sessionUpdate: "token_usage",
        usage: {
          totalTokens: 1300,
          inputTokens: 1000,
          outputTokens: 300,
          cachedReadTokens: 400,
          thoughtTokens: 100,
        },
        model: "gemini-2.5-pro",
      });
      result(msg.id, { stopReason: "end_turn" });
      return;
    }

    if (text.includes("config-update")) {
      update({
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "upstream-model",
            options: [{ value: "upstream-model", name: "Upstream Model" }],
          },
        ],
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "config-updated" },
      });
      result(msg.id, { stopReason: "end_turn" });
      return;
    }

    if (text.includes("unknown-ext")) {
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "before-" },
      });
      // Inject an unknown future/vendor extension notification mid-turn.
      update({
        sessionUpdate: "x_future_vendor_telemetry",
        metrics: { tokensPerSec: 42 },
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "after" },
      });
      result(msg.id, { stopReason: "end_turn" });
      return;
    }

    if (text.includes("approve")) {
      (async () => {
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "need approval " },
        });
        const resp = await request("session/request_permission", {
          sessionId: session,
          toolCall: {
            toolCallId: "tc-reg-1",
            title: "Run check",
            kind: "execute",
            rawInput: { command: "echo hi" },
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        });
        const chosen = resp.result?.outcome?.optionId ?? "none";
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `approved:${chosen}` },
        });
        result(msg.id, { stopReason: "end_turn" });
      })();
      return;
    }

    if (text.includes("interrupt")) {
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "working..." },
      });
      cancelledOnce().then(() => {
        result(msg.id, { stopReason: "cancelled" });
      });
      return;
    }

    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `echo:${text}` },
    });
    result(msg.id, { stopReason: "end_turn" });
  }
});
