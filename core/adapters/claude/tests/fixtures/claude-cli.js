import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

function readArgValue(flag) {
  const prefix = flag + "=";
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === flag && i + 1 < process.argv.length) {
      return process.argv[i + 1];
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return null;
}

const session = readArgValue("--resume") ?? randomUUID();
const questions = [{
  question: "Which fixture?",
  header: "Fixture",
  multiSelect: false,
  options: [
    { label: "Red", description: "Red fixture" },
    { label: "Blue", description: "Blue fixture" },
  ],
}];

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function request(id, tool, input) {
  send({
    type: "control_request",
    request_id: id,
    request: { subtype: "can_use_tool", tool_name: tool, input, tool_use_id: id },
  });
}

function result(text) {
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: session,
    uuid: randomUUID(),
    result: text,
  });
}

function emitStream(event, parentToolUseId = null) {
  send({
    type: "stream_event",
    event,
    parent_tool_use_id: parentToolUseId,
    session_id: session,
    uuid: randomUUID(),
  });
}

function emitStructuredScenario() {
  const msgId = "msg-structured-1";
  // 1. Streamed thinking block + streamed Bash tool_use with partial JSON + authoritative assistant message.
  emitStream({ type: "message_start", message: { id: msgId } });
  emitStream({
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "Inspecting " },
  });
  emitStream({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "workspace state." },
  });
  emitStream({ type: "content_block_stop", index: 0 });

  emitStream({
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "tool-cmd-1", name: "Bash", input: {} },
  });
  emitStream({
    type: "content_block_delta",
    index: 1,
    delta: { type: "input_json_delta", partial_json: '{"command":"echo hi"}' },
  });
  emitStream({ type: "content_block_stop", index: 1 });

  // Authoritative assistant message repeats the same thinking & Bash tool_use plus 5 other tool kinds + TodoWrite + Agent parent.
  send({
    type: "assistant",
    parent_tool_use_id: null,
    session_id: session,
    uuid: randomUUID(),
    message: {
      id: msgId,
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Inspecting workspace state." },
        { type: "tool_use", id: "tool-cmd-1", name: "Bash", input: { command: "echo hi" } },
        { type: "tool_use", id: "tool-cmd-fail", name: "Bash", input: { command: "false" } },
        { type: "tool_use", id: "tool-read-1", name: "Read", input: { file_path: "README.md" } },
        { type: "tool_use", id: "tool-edit-1", name: "Edit", input: { file_path: "src/app.rs", old_string: "a", new_string: "b" } },
        { type: "tool_use", id: "tool-search-1", name: "Grep", input: { pattern: "ToolKind" } },
        { type: "tool_use", id: "tool-web-1", name: "WebFetch", input: { url: "https://example.com" } },
        { type: "tool_use", id: "tool-mcp-1", name: "mcp__github__search_code", input: { query: "pamu" } },
        {
          type: "tool_use",
          id: "tool-todo-1",
          name: "TodoWrite",
          input: {
            todos: [
              { id: "1", content: "Inspect repository", status: "completed" },
              { id: "2", content: "Run tests", status: "in_progress" },
            ],
          },
        },
        { type: "tool_use", id: "tool-task-create", name: "TaskCreate", input: { subject: "Verify build" } },
        { type: "tool_use", id: "tool-task-update", name: "TaskUpdate", input: { taskId: "3", status: "completed" } },
        { type: "tool_use", id: "tool-agent-1", name: "Agent", input: { description: "Run child researcher" } },
      ],
    },
  });

  // Top-level tool progress for Bash command.
  send({
    type: "tool_progress",
    tool_use_id: "tool-cmd-1",
    tool_name: "Bash",
    parent_tool_use_id: null,
    elapsed_time_seconds: 1,
    session_id: session,
    uuid: randomUUID(),
  });

  // Nested subagent messages with parent_tool_use_id != null MUST be completely ignored.
  emitStream({ type: "message_start", message: { id: "msg-child-1" } }, "tool-agent-1");
  emitStream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "CHILD_SECRET_THINKING" } }, "tool-agent-1");
  emitStream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "CHILD_SECRET_TEXT" } }, "tool-agent-1");
  send({
    type: "assistant",
    parent_tool_use_id: "tool-agent-1",
    session_id: session,
    uuid: randomUUID(),
    message: {
      id: "msg-child-1",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "CHILD_SECRET_THINKING" },
        { type: "tool_use", id: "child-tool-1", name: "Bash", input: { command: "echo child" } },
        { type: "text", text: "CHILD_SECRET_TEXT" },
      ],
    },
  });
  send({
    type: "tool_progress",
    tool_use_id: "child-tool-1",
    tool_name: "Bash",
    parent_tool_use_id: "tool-agent-1",
    elapsed_time_seconds: 1,
    session_id: session,
    uuid: randomUUID(),
  });
  send({
    type: "user",
    parent_tool_use_id: "tool-agent-1",
    session_id: session,
    uuid: randomUUID(),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "child-tool-1", content: "child output" }],
    },
  });

  // Top-level tool results for main thread calls.
  send({
    type: "user",
    parent_tool_use_id: null,
    session_id: session,
    uuid: randomUUID(),
    tool_use_result: { stdout: "hi\n", stderr: "", exitCode: 0 },
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool-cmd-1", content: "hi\n" }],
    },
  });
  send({
    type: "user",
    parent_tool_use_id: null,
    session_id: session,
    uuid: randomUUID(),
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tool-cmd-fail", content: "Exit code 2: permission denied", is_error: true },
        { type: "tool_result", tool_use_id: "tool-read-1", content: [{ type: "text", text: "# Pamu" }] },
        { type: "tool_result", tool_use_id: "tool-edit-1", content: "Updated src/app.rs" },
        { type: "tool_result", tool_use_id: "tool-search-1", content: "core/provider-api/src/lib.rs:319" },
        { type: "tool_result", tool_use_id: "tool-web-1", content: "Example Domain" },
        { type: "tool_result", tool_use_id: "tool-mcp-1", content: "Found 3 matches" },
        { type: "tool_result", tool_use_id: "tool-todo-1", content: "Todos updated" },
        { type: "tool_result", tool_use_id: "tool-task-create", content: "Created task 3" },
        { type: "tool_result", tool_use_id: "tool-task-update", content: "Updated task 3" },
        { type: "tool_result", tool_use_id: "tool-agent-1", content: "Subagent finished summary" },
      ],
    },
  });

  emitStream({ type: "message_start", message: { id: "msg-final-1" } });
  emitStream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Structured complete." } });
  emitStream({ type: "content_block_stop", index: 0 });
  result("Structured complete.");
}

function emitFailureScenario() {
  send({
    type: "assistant",
    parent_tool_use_id: null,
    error: "rate_limit",
    session_id: session,
    uuid: randomUUID(),
    message: { id: "msg-err-1", role: "assistant", content: [] },
  });
  send({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    session_id: session,
    uuid: randomUUID(),
    errors: ["HTTP 429 rate limit exceeded", "Please retry after 10s"],
  });
}

let hotSwitchedModel = null;

function inspectObservedPolicy() {
  return JSON.stringify({
    pid: process.pid,
    argv: process.argv.slice(2),
    permissionMode: readArgValue("--permission-mode"),
    tools: readArgValue("--tools"),
    allowedTools: readArgValue("--allowedTools"),
    disallowedTools: readArgValue("--disallowedTools"),
    model: hotSwitchedModel ?? readArgValue("--model"),
    cliModel: readArgValue("--model"),
    hotSwitchedModel,
    effort: readArgValue("--effort"),
    dangerouslySkipPermissions:
      process.argv.includes("--dangerously-skip-permissions") ||
      process.argv.includes("--allow-dangerously-skip-permissions"),
    resume: readArgValue("--resume"),
  });
}

if (process.argv.includes("--version")) {
  console.log("2.1.317 (Claude fixture)");
} else if (process.argv.includes("auth") && process.argv.includes("status")) {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  const profileAuthPath = configDir ? join(configDir, "auth-state.json") : null;
  if (profileAuthPath && existsSync(profileAuthPath)) {
    const profilePayload = JSON.parse(readFileSync(profileAuthPath, "utf8"));
    console.log(
      JSON.stringify({
        ...profilePayload,
        observedConfigDir: configDir,
        observedCustomTag: process.env.PAMU_CLAUDE_CUSTOM_TAG ?? null,
        observedLeakedSession: process.env.CLAUDE_CODE_SESSION_ID ?? null,
        observedLeakedClaudeCode: process.env.CLAUDECODE ?? null,
        observedElectronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
        hasHome: Boolean(process.env.HOME || process.env.USERPROFILE),
      }),
    );
    if (!profilePayload.loggedIn) {
      process.exit(1);
    }
  } else {
    const mode = process.env.PAMU_CLAUDE_AUTH_MODE ?? "authenticated";
    if (mode === "authenticated") {
      console.log(
        JSON.stringify({
          loggedIn: true,
          authMethod: "claude.ai",
          subscriptionType: "max",
          email: "dev@example.com",
        }),
      );
    } else if (mode === "unauthenticated") {
      console.log(JSON.stringify({ loggedIn: false }));
      process.exit(1);
    } else {
      console.error("unknown status");
      process.exit(1);
    }
  }
} else {
  let turn = 0;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.type === "control_request") {
      if (message.request?.subtype === "get_usage") {
        const usageMode = process.env.PAMU_CLAUDE_USAGE_MODE ?? "rate_limits";
        if (usageMode === "unsupported") {
          send({
            type: "control_response",
            response: {
              subtype: "error",
              request_id: message.request_id,
              error: "Unsupported control request: get_usage",
            },
          });
        } else if (usageMode === "unavailable") {
          send({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: message.request_id,
              response: {
                subscription_type: null,
                rate_limits_available: false,
                rate_limits: null,
              },
            },
          });
        } else if (usageMode !== "hang") {
          send({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: message.request_id,
              response: {
                subscription_type: "max",
                rate_limits_available: true,
                rate_limits: {
                  five_hour: {
                    utilization: 27,
                    resets_at: "2030-01-01T05:00:00.000Z",
                  },
                  seven_day: {
                    utilization: 54,
                    resets_at: "2030-01-07T00:00:00.000Z",
                  },
                },
              },
            },
          });
        }
        continue;
      }
      if (message.request?.subtype === "set_model") {
        hotSwitchedModel = message.request.model ?? null;
      }
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: {
            commands: [
              { name: "review", description: "Review code changes", argumentHint: "[path]" },
              { name: "init", description: "Initialize CLAUDE.md", argumentHint: "" },
            ],
            agents: [],
            output_style: "default",
            available_output_styles: ["default"],
            models: [
              {
                value: "default",
                displayName: "Default",
                description: "CLI default",
              },
              {
                value: "claude-sonnet-4-6",
                displayName: "Claude Sonnet 4.6",
                description: "Balanced coding model",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high"],
              },
              {
                value: "claude-opus-4-6",
                displayName: "Claude Opus 4.6",
                description: "Deep reasoning model",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "max"],
              },
            ],
            account: {},
          },
        },
      });
    } else if (message.type === "user") {
      turn++;
      send({ type: "system", subtype: "init", session_id: session, uuid: randomUUID() });
      const content = message.message?.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part) => part?.text ?? "").join("")
          : "";
      if (text === "resume") {
        result("resumed");
      } else if (text === "inspect-env") {
        result(
          JSON.stringify({
            claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
            customTag: process.env.PAMU_CLAUDE_CUSTOM_TAG ?? null,
            hasHome: Boolean(process.env.HOME || process.env.USERPROFILE),
            leakedClaudeCode: process.env.CLAUDECODE ?? null,
            leakedSessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
            leakedElectron: process.env.ELECTRON_RUN_AS_NODE ?? null,
            anthropicModel: process.env.ANTHROPIC_MODEL ?? null,
            anthropicHaikuModel: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? null,
            anthropicSonnetModel: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? null,
            anthropicOpusModel: process.env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? null,
            claudeSubagentModel: process.env.CLAUDE_CODE_SUBAGENT_MODEL ?? null,
          }),
        );
      } else if (
        text === "inspect-policy" ||
        text.startsWith("/compact inspect-policy")
      ) {
        result(inspectObservedPolicy());
      } else if (text.startsWith("/inspect-attachments")) {
        result(
          JSON.stringify({
            isArray: Array.isArray(content),
            blocks: Array.isArray(content)
              ? content.map((part) => ({
                  type: part.type,
                  text: part.type === "text" ? part.text : null,
                  mediaType: part.source?.media_type ?? null,
                  dataLen: part.source?.data?.length ?? 0,
                }))
              : [{ type: "text", text: content, mediaType: null, dataLen: 0 }],
          }),
        );
      } else if (text.startsWith("/")) {
        result(`VERBATIM:${text}`);
      } else if (text === "structured") {
        emitStructuredScenario();
      } else if (text === "fail") {
        emitFailureScenario();
      } else {
        request("approval-" + turn, "Write", { file_path: "fixture.txt", content: "fixture" });
      }
    } else if (message.type === "control_response") {
      const { request_id: id, response } = message.response;
      if (id === "approval-" + turn && response?.behavior === "allow") {
        request("question-" + turn, "AskUserQuestion", { questions });
      } else if (id === "question-" + turn && response?.behavior === "allow") {
        result(response.updatedInput.answers["Which fixture?"]);
      } else {
        result("Declined");
      }
    }
  }
}
