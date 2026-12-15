import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// Dedicated Antigravity (`agy`) CLI & ACP v1 test fixture:
// - `--version`: optionally records each spawn to `AGY_VERSION_COUNTER_FILE` (proves zero-unpack cache).
// - `usage --json`: emits per-model quota utilization payloads (or exits non-zero when `AGY_USAGE_FAIL=1`).
// - `acp --login`: emits validated/malformed OAuth URLs, supports normal completion, hang/cancel/timeout, and error.
// - `acp`: handles `initialize`, `session/{new,resume,load,set_mode,set_config_option,prompt,cancel}`,
//   `session/request_permission`, and `elicitation/create` (`mode: "form"`), enforcing `agy` quirks
//   (rejects `yolo`/`auto_edit` in `session/set_mode`, varies `thought_level` per model, and reports
//   `--gemini-dir`, scrubbed env vars, `SSH_CONNECTION`, `TEMP`, inline images, external MCP, and auth env).

function readArgValue(flag) {
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === flag && i + 1 < process.argv.length) {
      return process.argv[i + 1];
    }
    if (process.argv[i].startsWith(`${flag}=`)) {
      return process.argv[i].slice(flag.length + 1);
    }
  }
  return null;
}

const geminiDir = readArgValue("--gemini-dir") ?? process.env.GEMINI_HOME ?? null;

if (process.argv.includes("--version")) {
  const counterFile = process.env.AGY_VERSION_COUNTER_FILE;
  if (counterFile) {
    appendFileSync(counterFile, `${process.env.TEMP ?? process.env.TMPDIR ?? ""}\n`);
  }
  console.log(process.env.AGY_FIXTURE_VERSION ?? "1.5.2 (Antigravity fixture)");
  process.exit(0);
}

if (process.argv.includes("usage")) {
  if (process.env.AGY_USAGE_FAIL === "1") {
    console.error("usage command unavailable");
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      geminiDir,
      models: [
        {
          id: "gemini-2.5-pro",
          label: "Gemini 2.5 Pro",
          usedPercent: 42.5,
          resetAt: "2026-07-01T12:00:00Z",
        },
        {
          id: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          remainingFraction: 0.25,
          resetAt: "2026-07-01T14:00:00Z",
        },
      ],
    }),
  );
  process.exit(0);
}

if (process.argv.includes("--login")) {
  const scenario = process.env.AGY_LOGIN_SCENARIO ?? "success";
  if (scenario === "bad-url") {
    console.log("Open https://accounts.google.com.evil.example/oauth to continue");
    console.error("Invalid OAuth endpoint");
    process.exit(1);
  }
  if (scenario === "fail") {
    console.error("OAuth login rejected by server");
    process.exit(1);
  }
  if (scenario === "hang") {
    console.log("Please open https://accounts.google.com/o/oauth2/v2/auth?state=hang-test");
    setInterval(() => {}, 10_000);
  } else {
    console.log("Please visit https://accounts.google.com/o/oauth2/v2/auth?state=ok-123");
    setTimeout(() => {
      if (geminiDir) {
        mkdirSync(geminiDir, { recursive: true });
        writeFileSync(
          join(geminiDir, "oauth_creds.json"),
          JSON.stringify({
            access_token: "fixture-access-token",
            refresh_token: "fixture-refresh-token",
            email: process.env.AGY_LOGIN_EMAIL ?? "antigravity@example.com",
          }),
        );
      }
      console.log("Login successful");
      process.exit(0);
    }, 80);
  }
} else {
  const MODEL_THOUGHT_LEVELS = {
    "gemini-2.5-pro": {
      defaultLevel: "medium",
      levels: ["low", "medium", "high"],
    },
    "gemini-2.5-flash": {
      defaultLevel: "low",
      levels: ["minimal", "low", "medium"],
    },
    "gemini-2.0-flash-lite": {
      defaultLevel: null,
      levels: [],
    },
  };

  let session = null;
  let currentMode = "default";
  let currentModel = "gemini-2.5-pro";
  let currentThought = "medium";
  let capturedMcpServers = [];
  let pendingCancelResolve = null;

  function buildConfigOptions() {
    const options = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: [
          { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro", description: "Flagship reasoning" },
          { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash", description: "Fast multimodal" },
          { value: "gemini-2.0-flash-lite", name: "Gemini 2.0 Flash Lite", description: "No thinking" },
        ],
      },
    ];
    const spec = MODEL_THOUGHT_LEVELS[currentModel];
    if (spec && spec.levels.length > 0) {
      options.push({
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        type: "select",
        currentValue: currentThought ?? spec.defaultLevel,
        options: spec.levels.map((level) => ({ value: level, name: level })),
      });
    }
    return options;
  }

  function send(message) {
    process.stdout.write(JSON.stringify(message) + "\n");
  }

  function result(id, value) {
    send({ jsonrpc: "2.0", id, result: value });
  }

  function update(change) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: change } });
  }

  function chunk(text) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }

  const answers = new Map();
  const WRITE_OPTIONS = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];

  const DEFAULT_MODES = {
    availableModes: [
      { id: "default", name: "Default" },
      { id: "read_only", name: "Read Only" },
    ],
  };

  function resetSessionState(nextSessionId, mcpServers) {
    session = nextSessionId;
    currentMode = "default";
    currentModel = "gemini-2.5-pro";
    currentThought = "medium";
    capturedMcpServers = mcpServers ?? [];
  }

  function askRpc(method, params) {
    const id = randomUUID();
    return new Promise((resolve) => {
      send({ jsonrpc: "2.0", id, method, params });
      answers.set(id, resolve);
    });
  }

  function askPermission(toolCall, options) {
    return askRpc("session/request_permission", {
      sessionId: session,
      toolCall,
      options,
    });
  }

  function askElicitation(params) {
    return askRpc("elicitation/create", params);
  }

  function replyPermission(promptId, toolCall) {
    void askPermission(toolCall, WRITE_OPTIONS).then((res) => {
      chunk(JSON.stringify({ outcome: res.outcome, mode: currentMode }));
      result(promptId, { stopReason: "end_turn" });
    });
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.id !== undefined && message.method !== undefined) {
      switch (message.method) {
        case "initialize":
          result(message.id, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              mcpCapabilities: { http: true, sse: true },
              sessionCapabilities: { resume: {} },
              auth: {},
            },
            authMethods: [],
            agentInfo: { name: "agy-fixture", version: "1.5.2" },
          });
          break;
        case "session/new": {
          resetSessionState(randomUUID(), message.params?.mcpServers);
          const modes = process.env.AGY_OMIT_MODES === "1"
            ? undefined
            : { ...DEFAULT_MODES, currentModeId: currentMode };
          result(message.id, {
            sessionId: session,
            ...(modes ? { modes } : {}),
            configOptions: buildConfigOptions(),
          });
          update({
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "plan", description: "Create a plan" },
            ],
          });
          break;
        }
        case "session/resume":
        case "session/load": {
          resetSessionState(
            message.params.sessionId ?? randomUUID(),
            message.params?.mcpServers,
          );
          result(message.id, {
            sessionId: session,
            modes: { ...DEFAULT_MODES, currentModeId: currentMode },
            configOptions: buildConfigOptions(),
          });
          break;
        }
        case "session/set_mode": {
          const requested = message.params.modeId;
          if (requested === "yolo" || requested === "auto_edit") {
            send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: `Unsupported mode ${requested}` },
            });
          } else {
            currentMode = requested;
            result(message.id, {});
          }
          break;
        }
        case "session/set_config_option":
          if (message.params.configId === "model") {
            currentModel = message.params.value;
            const spec = MODEL_THOUGHT_LEVELS[currentModel];
            currentThought = spec?.defaultLevel ?? null;
          } else if (message.params.configId === "thought_level") {
            currentThought = message.params.value;
          }
          result(message.id, { configOptions: buildConfigOptions() });
          break;
        case "session/prompt": {
          const blocks = message.params.prompt ?? [];
          const text = blocks.map((b) => b?.text ?? "").join("");
          if (text === "inspect-env") {
            const settingsFile = geminiDir ? join(geminiDir, "settings.json") : null;
            const settingsJson =
              settingsFile && existsSync(settingsFile)
                ? JSON.parse(readFileSync(settingsFile, "utf8"))
                : null;
            chunk(
              JSON.stringify({
                geminiDirArg: readArgValue("--gemini-dir"),
                geminiHome: process.env.GEMINI_HOME ?? null,
                forceFileStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE ?? null,
                disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
                pythonUnbuffered: process.env.PYTHONUNBUFFERED ?? null,
                sshConnection: process.env.SSH_CONNECTION ?? null,
                geminiApiKey: process.env.GEMINI_API_KEY ?? null,
                googleApiKey: process.env.GOOGLE_API_KEY ?? null,
                gcpProject: process.env.GOOGLE_CLOUD_PROJECT ?? null,
                gcpLocation: process.env.GOOGLE_CLOUD_LOCATION ?? null,
                useVertexAi: process.env.GOOGLE_GENAI_USE_VERTEXAI ?? null,
                electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
                browser: process.env.BROWSER ?? null,
                tempDir: process.env.TEMP ?? process.env.TMPDIR ?? null,
                customTag: process.env.AGY_CUSTOM_TAG ?? null,
                profileSettings: settingsJson,
                acpMode: currentMode,
              }),
            );
            result(message.id, { stopReason: "end_turn" });
          } else if (text === "perm-edit-in") {
            replyPermission(message.id, {
              toolCallId: "edit-in",
              title: "Edit inside",
              kind: "edit",
              locations: [{ path: "inside.txt" }],
            });
          } else if (text === "perm-edit-out") {
            const outsidePath = process.env.AGY_OUTSIDE_FILE ?? "../outside.txt";
            replyPermission(message.id, {
              toolCallId: "edit-out",
              title: "Edit outside",
              kind: "edit",
              locations: [{ path: outsidePath }],
            });
          } else if (text === "perm-exec") {
            replyPermission(message.id, {
              toolCallId: "exec-1",
              title: "Run shell",
              kind: "execute",
              rawInput: { command: "echo hi" },
            });
          } else if (text === "tool-progress") {
            update({
              sessionUpdate: "tool_call",
              toolCallId: "tc-read-1",
              title: "Read Cargo.toml",
              kind: "read",
              status: "pending",
              rawInput: { path: "Cargo.toml" },
            });
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-read-1",
              status: "in_progress",
            });
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-read-1",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "[package]\nname = \"demo\"" } }],
            });
            chunk("tool-done");
            result(message.id, { stopReason: "end_turn" });
          } else if (text === "ask-choice") {
            void askPermission(
              {
                toolCallId: "q-1",
                title: "Select framework",
                kind: "other",
                rawInput: { question: "Which target framework?" },
              },
              [
                { optionId: "opt-react", name: "React", kind: "allow_once" },
                { optionId: "opt-vue", name: "Vue", kind: "allow_once" },
              ],
            ).then((res) => {
              chunk(JSON.stringify({ chosenOption: res.outcome?.optionId ?? null }));
              result(message.id, { stopReason: "end_turn" });
            });
          } else if (text === "ask-form") {
            void askElicitation({
              sessionId: session,
              mode: "form",
              message: "Configure release",
              requestedSchema: {
                type: "object",
                title: "Release Form",
                _meta: { fieldOrder: ["target_env", "notes"] },
                required: ["target_env", "notes"],
                properties: {
                  target_env: {
                    type: "string",
                    title: "Target Environment",
                    oneOf: [
                      { const: "prod", title: "Production" },
                      { const: "staging", title: "Staging" },
                    ],
                  },
                  notes: { type: "string", title: "Release Notes" },
                },
              },
            }).then((formRes) => {
              chunk(JSON.stringify(formRes));
              result(message.id, { stopReason: "end_turn" });
            });
          } else if (text === "inspect-state") {
            chunk(
              JSON.stringify({
                sessionId: session,
                model: currentModel,
                thought: currentThought,
                mode: currentMode,
                mcpServers: capturedMcpServers,
              }),
            );
            result(message.id, { stopReason: "end_turn" });
          } else if (text.includes("inspect-image")) {
            const images = blocks
              .filter((b) => b?.type === "image")
              .map((b) => ({
                mimeType: b.mimeType ?? null,
                base64Len: typeof b.data === "string" ? b.data.length : 0,
              }));
            chunk(JSON.stringify({ text, images }));
            result(message.id, { stopReason: "end_turn" });
          } else if (text === "hang-turn") {
            chunk("working...");
            pendingCancelResolve = () => {
              result(message.id, { stopReason: "cancelled" });
            };
          } else {
            chunk(`agy:${text}`);
            result(message.id, { stopReason: "end_turn" });
          }
          break;
        }
        default:
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
      }
    } else if (message.method === "session/cancel") {
      if (pendingCancelResolve) {
        const resolve = pendingCancelResolve;
        pendingCancelResolve = null;
        resolve();
      }
    } else if (message.id !== undefined && message.result !== undefined) {
      answers.get(message.id)?.(message.result);
    }
  }
}
