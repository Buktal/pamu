// Full-featured Pi RPC test fixture: dynamically imports Pamu's materialized approval extension,
// supports model/command discovery, hot model/thinking switching, streaming reasoning & tool
// progress, inline images, compact, structured errors, env/args capture, and session resume.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function findArgValue(args, flag) {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

function finishText(text, extraBlocks = []) {
  emit({ type: "message_start", message: { role: "assistant" } });
  const contentIndex = extraBlocks.length;
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex, delta: text },
  });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [...extraBlocks, { type: "text", text }],
    },
  });
  emit({ type: "agent_settled" });
}

if (process.argv.includes("--version")) {
  const customMarker = process.env.PAMU_TEST_ENV_MARKER;
  console.log(customMarker ? `1.4.0-${customMarker}` : "1.4.0");
  process.exit(0);
}

const args = process.argv.slice(2);
if (findArgValue(args, "--mode") !== "rpc") {
  process.stderr.write("Pi fixture requires --mode rpc\n");
  process.exit(2);
}

const extensionPath = findArgValue(args, "--extension");
const ephemeral = args.includes("--no-session");
const requestedSession = findArgValue(args, "--session");
const sessionFile = requestedSession ? resolve(requestedSession) : resolve("pi-rpc-session.jsonl");

let sessionHistory = [];
if (!ephemeral) {
  if (requestedSession) {
    if (!existsSync(sessionFile)) {
      process.stderr.write(`Missing session file: ${sessionFile}\n`);
      process.exit(3);
    }
    const existing = readFileSync(sessionFile, "utf8").trim();
    if (existing.length > 0) {
      sessionHistory = existing.split("\n").map((line) => JSON.parse(line));
    }
  } else {
    writeFileSync(sessionFile, "", { flag: "a" });
  }
}

// Load and activate the real materialized Pamu approval + MCP extension when provided.
const toolCallHandlers = [];
const registeredTools = new Map();
const pendingUi = new Map();
let uiCounter = 0;

if (extensionPath) {
  const mod = await import(pathToFileURL(resolve(extensionPath)).href);
  const activate = mod.default;
  if (typeof activate === "function") {
    await activate({
      on(eventName, handler) {
        if (eventName === "tool_call") {
          toolCallHandlers.push(handler);
        }
      },
      registerTool(def) {
        if (def && typeof def.name === "string") {
          registeredTools.set(def.name, def);
        }
      },
    });
  }
}

function requestConfirm(title, message) {
  const id = `ui-confirm-${++uiCounter}`;
  return new Promise((resolveConfirm) => {
    pendingUi.set(id, (response) => {
      resolveConfirm(Boolean(response.confirmed) && !response.cancelled);
    });
    emit({
      type: "extension_ui_request",
      method: "confirm",
      id,
      title,
      message,
    });
  });
}

async function runToolThroughExtension(toolCallId, toolName, input) {
  emit({
    type: "tool_execution_start",
    toolCallId,
    toolName,
    args: input,
  });

  const controller = new AbortController();
  const context = {
    cwd: process.cwd(),
    signal: controller.signal,
    ui: {
      confirm: (title, message) => requestConfirm(title, message),
    },
  };

  for (const handler of toolCallHandlers) {
    const decision = await handler({ toolName, input }, context);
    if (decision && decision.block === true) {
      const reason = decision.reason || "Blocked by extension";
      emit({
        type: "tool_execution_end",
        toolCallId,
        toolName,
        isError: true,
        result: {
          content: [{ type: "text", text: reason }],
        },
      });
      return { blocked: true, reason };
    }
  }

  const registered = registeredTools.get(toolName);
  if (registered && typeof registered.execute === "function") {
    try {
      const execResult = await registered.execute(
        toolCallId,
        input,
        controller.signal,
        undefined,
        context,
      );
      const outputText = Array.isArray(execResult?.content)
        ? execResult.content.map((c) => c.text ?? JSON.stringify(c)).join("\n")
        : JSON.stringify(execResult ?? {});
      emit({
        type: "tool_execution_end",
        toolCallId,
        toolName,
        isError: false,
        result: {
          content: [{ type: "text", text: outputText }],
        },
      });
      return { blocked: false, reason: null, output: outputText };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      emit({
        type: "tool_execution_end",
        toolCallId,
        toolName,
        isError: true,
        result: {
          content: [{ type: "text", text: reason }],
        },
      });
      return { blocked: false, isError: true, reason };
    }
  }

  emit({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    isError: false,
    result: {
      content: [{ type: "text", text: `executed:${toolName}` }],
    },
  });
  return { blocked: false, reason: null };
}

const reportedModels = [
  {
    provider: "anthropic",
    id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    description: "Anthropic flagship model",
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: { off: 0, minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384 },
  },
  {
    provider: "openrouter",
    id: "anthropic/claude-3.7-sonnet",
    name: "OpenRouter Claude 3.7 Sonnet",
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: { off: 0, low: 2048, medium: 4096, high: 8192, minimal: null },
  },
  {
    provider: "corp/proxy",
    id: "google/gemini-2.5-pro",
    name: "Corp Proxy Gemini 2.5 Pro",
    reasoning: false,
    input: ["text"],
  },
];

let activeModel = { provider: "anthropic", id: "claude-sonnet-4" };
let activeThinking = "medium";
let catalogCallCount = 0;

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

async function handleCommand(command) {
  const { id, type } = command;
  switch (type) {
    case "get_state": {
      const data = {
        model: activeModel,
        thinkingLevel: activeThinking,
      };
      if (!ephemeral) {
        data.sessionFile = sessionFile;
      }
      emit({ type: "response", command: type, id, success: true, data });
      return;
    }
    case "get_available_models": {
      catalogCallCount += 1;
      const failAfterRaw = process.env.PAMU_PI_FAIL_MODEL_CATALOG_AFTER;
      const failAfter = failAfterRaw ? Number.parseInt(failAfterRaw, 10) : Number.NaN;
      if (
        process.env.PAMU_PI_FAIL_MODEL_CATALOG === "1" ||
        (!Number.isNaN(failAfter) && catalogCallCount > failAfter)
      ) {
        emit({
          type: "response",
          command: type,
          id,
          success: false,
          error: "catalog RPC unavailable",
        });
        return;
      }
      emit({
        type: "response",
        command: type,
        id,
        success: true,
        data: { models: reportedModels },
      });
      return;
    }
    case "get_commands": {
      emit({
        type: "response",
        command: type,
        id,
        success: true,
        data: {
          commands: [
            { name: "review", description: "Review local changes", source: "extension" },
            { name: "skill:internal-only", description: "Skill entry", source: "skill" },
            { name: "fix", description: "Fix failing tests", source: "prompt" },
          ],
        },
      });
      return;
    }
    case "set_model": {
      const match = reportedModels.find(
        (m) => m.provider === command.provider && m.id === command.modelId,
      );
      if (!match && command.provider !== "custom") {
        emit({
          type: "response",
          command: type,
          id,
          success: false,
          error: `Unknown model ${command.provider}/${command.modelId}`,
        });
        return;
      }
      activeModel = { provider: command.provider, id: command.modelId };
      activeThinking = "medium";
      emit({
        type: "response",
        command: type,
        id,
        success: true,
        data: activeModel,
      });
      return;
    }
    case "set_thinking_level": {
      activeThinking = command.level;
      emit({
        type: "response",
        command: type,
        id,
        success: true,
        data: { level: activeThinking },
      });
      return;
    }
    case "compact": {
      emit({ type: "response", command: type, id, success: true, data: { compacted: true } });
      emit({ type: "compaction_start" });
      emit({
        type: "compaction_end",
        result: {
          summary: command.customInstructions
            ? `compacted:${command.customInstructions}`
            : "compacted:default",
          tokensAfter: 11200,
          contextWindow: 200000,
        },
      });
      return;
    }
    case "extension_ui_response": {
      const resolver = pendingUi.get(id);
      if (resolver) {
        pendingUi.delete(id);
        resolver(command);
      }
      return;
    }
    case "abort": {
      emit({ type: "response", command: type, id, success: true });
      emit({ type: "agent_settled" });
      return;
    }
    case "prompt": {
      const message = command.message ?? "";
      if (message === "rpc-reject") {
        emit({
          type: "response",
          command: type,
          id,
          success: false,
          error: "HTTP 429 rate limit exceeded",
        });
        return;
      }
      emit({ type: "response", command: type, id, success: true });
      emit({ type: "agent_start" });

      if (!ephemeral) {
        sessionHistory.push({ message, model: `${activeModel.provider}/${activeModel.id}` });
        writeFileSync(
          sessionFile,
          sessionHistory.map((row) => JSON.stringify(row)).join("\n") + "\n",
        );
      }

      if (message === "inspect-launch") {
        finishText(
          JSON.stringify({
            args,
            envMarker: process.env.PAMU_TEST_ENV_MARKER ?? null,
            permissionMode: process.env.PAMU_PI_PERMISSION_MODE ?? null,
            model: `${activeModel.provider}/${activeModel.id}`,
            thinking: activeThinking,
            historyCount: sessionHistory.length,
          }),
        );
        return;
      }

      if (message === "inspect-model") {
        finishText(
          JSON.stringify({
            provider: activeModel.provider,
            modelId: activeModel.id,
            thinking: activeThinking,
          }),
        );
        return;
      }

      if (message.startsWith("inspect-images") || message.startsWith("/compact inspect-images")) {
        finishText(
          JSON.stringify({
            rpcType: "prompt",
            message,
            images: command.images ?? [],
          }),
        );
        return;
      }

      if (message === "stream-rich") {
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
        });
        emit({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "First " },
        });
        emit({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "thought." },
        });
        emit({
          type: "message_update",
          assistantMessageEvent: {
            type: "thinking_end",
            contentIndex: 0,
            thinking: "First thought.",
          },
        });

        emit({
          type: "tool_execution_start",
          toolCallId: "call-bash-1",
          toolName: "bash",
          args: { command: "echo hello" },
        });
        // Pi sends cumulative partialResult on each update; adapter must emit incremental deltas.
        emit({
          type: "tool_execution_update",
          toolCallId: "call-bash-1",
          toolName: "bash",
          partialResult: { content: [{ type: "text", text: "line1\n" }] },
        });
        emit({
          type: "tool_execution_update",
          toolCallId: "call-bash-1",
          toolName: "bash",
          partialResult: { content: [{ type: "text", text: "line1\nline2\n" }] },
        });
        emit({
          type: "tool_execution_end",
          toolCallId: "call-bash-1",
          toolName: "bash",
          isError: false,
          result: {
            content: [{ type: "text", text: "line1\nline2\n" }],
            details: { exitCode: 0 },
          },
        });

        emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Done!" },
        });
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "First thought." },
              { type: "text", text: "Done!" },
            ],
          },
        });
        emit({ type: "agent_settled" });
        return;
      }

      if (message === "model-error") {
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "401 Unauthorized: invalid api key",
            content: [],
          },
        });
        emit({ type: "agent_settled" });
        return;
      }

      if (message === "list-registered-tools") {
        finishText(
          JSON.stringify({
            tools: [...registeredTools.values()].map((tool) => ({
              name: tool.name,
              label: tool.label,
              description: tool.description,
            })),
          }),
        );
        return;
      }

      if (message.startsWith("tool:")) {
        const payload = JSON.parse(message.slice("tool:".length));
        const outcome = await runToolThroughExtension(
          payload.callId || "call-ext-1",
          payload.toolName,
          payload.input || {},
        );
        finishText(JSON.stringify(outcome));
        return;
      }

      finishText(`echo:${message}:history=${sessionHistory.length}`);
    }
  }
}

lines.on("line", (line) => {
  if (!line.trim()) return;
  const command = JSON.parse(line);
  handleCommand(command).catch((error) => {
    process.stderr.write(String(error) + "\n");
    process.exit(1);
  });
});
