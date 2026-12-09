import { createServer } from "node:http";

const VERSION = "2.2.5";

if (process.argv.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}

if (process.argv[2] !== "serve") {
  console.error("Expected serve subcommand");
  process.exit(2);
}

if (process.env.OPENCODE_SERVER_PASSWORD !== undefined) {
  console.error("Legacy OPENCODE_SERVER_PASSWORD must be stripped for OpenCode 2.x");
  process.exit(3);
}

const portArg = process.argv.find((arg) => arg.startsWith("--port="));
const port = Number(portArg ? portArg.split("=")[1] : "0");
const password = process.env.OPENCODE_PASSWORD ?? "";
const expectedAuth = password
  ? "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64")
  : null;

const events = new Set();
const sessions = new Map();
let nextSessionNum = 0;

function send(response, status, payload) {
  if (payload !== undefined) {
    response.setHeader("content-type", "application/json");
  }
  response.writeHead(status);
  response.end(payload === undefined ? undefined : JSON.stringify(payload));
}

function emit(type, data) {
  const frame = { type, data };
  for (const response of events) {
    response.write("data: " + JSON.stringify(frame) + "\r\n\r\n");
  }
}

function complete(sessionId, text) {
  const block = { sessionID: sessionId, assistantMessageID: "assistant_" + Date.now(), ordinal: 0 };
  emit("session.text.started", block);
  emit("session.text.delta", { ...block, delta: text });
  emit("session.text.ended", { ...block, text });
  emit("session.execution.succeeded", { sessionID: sessionId });
}

function getOrCreateSession(id, init = {}) {
  let state = sessions.get(id);
  if (!state) {
    state = {
      id,
      resumed: false,
      directory: init.directory ?? "",
      permissions: init.permissions ?? [],
      model: init.model ?? null,
      pendingMode: null,
    };
    sessions.set(id, state);
  }
  return state;
}

const server = createServer(async (request, response) => {
  if (expectedAuth !== null && request.headers.authorization !== expectedAuth) {
    return send(response, 401, {
      _tag: "UnauthorizedError",
      message: "Authentication required",
    });
  }

  const { pathname } = new URL(request.url, "http://127.0.0.1");

  if (pathname === "/api/info" && request.method === "GET") {
    return send(response, 200, { version: VERSION, pid: process.pid });
  }

  if (pathname === "/api/event" && request.method === "GET") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": ready\r\n\r\n");
    events.add(response);
    response.on("close", () => events.delete(response));
    return;
  }

  if (pathname === "/api/model" && request.method === "GET") {
    return send(response, 200, {
      data: [
        {
          id: "claude-sonnet-4",
          providerID: "anthropic",
          name: "Claude Sonnet 4",
          family: "claude-4",
          capabilities: { input: ["text", "image"], output: ["text"] },
          variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        },
        {
          id: "gpt-5",
          providerID: "openai",
          name: "GPT-5",
          capabilities: { input: ["text"], output: ["text"] },
          variants: [{ id: "minimal" }, { id: "high" }],
        },
      ],
    });
  }

  if (pathname === "/api/provider" && request.method === "GET") {
    return send(response, 200, {
      data: [
        { id: "anthropic", name: "Anthropic" },
        { id: "openai", name: "OpenAI" },
      ],
    });
  }

  if (pathname === "/api/command" && request.method === "GET") {
    return send(response, 200, {
      data: [
        { name: "review", description: "Review pending changes", argumentHint: "[scope]" },
        { name: "init", description: "Initialize project instructions" },
      ],
    });
  }

  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

  if (pathname === "/api/session" && request.method === "POST") {
    if (!body.location?.directory) return send(response, 400, { message: "Missing directory" });
    nextSessionNum += 1;
    const id = nextSessionNum === 1 ? "ses_fixture" : `ses_fixture_${nextSessionNum}`;
    getOrCreateSession(id, {
      directory: body.location.directory,
      permissions: body.permissions ?? [],
      model: body.model ?? null,
    });
    return send(response, 200, { id });
  }

  const sessionMatch = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (!sessionMatch) {
    return send(response, 404, { message: "Not found" });
  }

  const sessionId = decodeURIComponent(sessionMatch[1]);
  const rest = sessionMatch[2] ?? "";

  if (rest === "" && request.method === "GET") {
    if (sessionId === "ses_missing" || sessions.get(sessionId)?.deleted) {
      return send(response, 404, { message: "Session not found" });
    }
    const state = getOrCreateSession(sessionId);
    state.resumed = true;
    return send(response, 200, {
      id: sessionId,
      directory: state.directory,
      forkedFrom: state.forkedFrom ?? null,
      cutoffMessageID: state.cutoffMessageID ?? null,
    });
  }

  if (rest === "" && request.method === "DELETE") {
    const state = sessions.get(sessionId);
    if (!state || state.deleted) {
      return send(response, 404, { message: "Session not found" });
    }
    state.deleted = true;
    return send(response, 204);
  }

  if (rest === "message" && request.method === "GET") {
    if (sessionId === "ses_missing") {
      return send(response, 404, { message: "Session not found" });
    }
    return send(response, 200, {
      data: [
        { info: { id: "msg_user_1", role: "user" }, parts: [{ type: "text", text: "Turn 1" }] },
        { info: { id: "msg_asst_1", role: "assistant" }, parts: [{ type: "text", text: "Reply 1" }] },
        { info: { id: "msg_user_2", role: "user" }, parts: [{ type: "text", text: "Turn 2" }] },
        { info: { id: "msg_asst_2", role: "assistant" }, parts: [{ type: "text", text: "Reply 2" }] },
        { info: { id: "msg_user_3", role: "user" }, parts: [{ type: "text", text: "Turn 3" }] },
        { info: { id: "msg_asst_3", role: "assistant" }, parts: [{ type: "text", text: "Reply 3" }] },
      ],
    });
  }

  if (rest === "fork" && request.method === "POST") {
    if (sessionId === "ses_missing") {
      return send(response, 404, { message: "Session not found" });
    }
    nextSessionNum += 1;
    const cutoff = body.messageID ? `before_${body.messageID}` : "full";
    const forkId = `${sessionId}_fork_${nextSessionNum}_${cutoff}`;
    const state = getOrCreateSession(forkId, {
      directory: sessions.get(sessionId)?.directory ?? "",
    });
    state.forkedFrom = sessionId;
    state.cutoffMessageID = body.messageID ?? null;
    return send(response, 200, {
      data: { id: forkId, title: `Fork of ${sessionId}` },
    });
  }

  if (rest === "move" && request.method === "POST") {
    const state = sessions.get(sessionId);
    if (!state || state.deleted) {
      return send(response, 404, { message: "Session not found" });
    }
    const targetDir = String(body.directory ?? "");
    if (!targetDir || targetDir.includes("fail-move")) {
      return send(response, 500, { message: "Simulated move failure" });
    }
    state.directory = targetDir;
    return send(response, 200, { id: sessionId, directory: targetDir });
  }

  if (rest === "" && request.method === "PATCH") {
    const state = getOrCreateSession(sessionId);
    if (body.permissions !== undefined) state.permissions = body.permissions;
    if (body.model !== undefined) state.model = body.model;
    return send(response, 200, { id: sessionId });
  }

  if (rest === "model" && request.method === "POST") {
    const state = getOrCreateSession(sessionId);
    if (body.model !== undefined) state.model = body.model;
    return send(response, 200, { id: sessionId });
  }

  if (rest === "compact" && request.method === "POST") {
    if (!events.size) return send(response, 409);
    emit("session.execution.started", { sessionID: sessionId });
    emit("session.usage", {
      sessionID: sessionId,
      usage: { usedTokens: 9600, maxTokens: 128000 },
    });
    complete(sessionId, "compacted");
    return send(response, 200, { ok: true });
  }

  if (rest === "command" && request.method === "POST") {
    if (!events.size) return send(response, 409);
    emit("session.execution.started", { sessionID: sessionId });
    complete(sessionId, `cmd:${body.name}:${body.text ?? ""}`);
    return send(response, 200, { ok: true });
  }

  if (rest === "prompt" && request.method === "POST") {
    if (!events.size) return send(response, 409);
    const state = getOrCreateSession(sessionId);
    const prompt = String(body.text ?? "");
    emit("session.execution.started", { sessionID: sessionId });

    if (prompt === "approve") {
      state.pendingMode = "round_trip";
      emit("permission.asked", {
        id: "request",
        sessionID: sessionId,
        action: "shell",
        resources: ["echo fixture"],
        save: ["echo fixture"],
      });
    } else if (prompt === "interrupt") {
      // Wait for explicit POST /interrupt.
    } else if (prompt === "crash") {
      setTimeout(() => process.exit(1), 25);
    } else if (prompt === "crash-approval") {
      emit("permission.asked", {
        id: "crash_req",
        sessionID: sessionId,
        action: "shell",
        resources: ["echo boom"],
      });
      setTimeout(() => process.exit(1), 40);
    } else if (prompt === "whoami") {
      const modelStr = state.model
        ? `${state.model.providerID}/${state.model.id}:${state.model.variant ?? "none"}`
        : "none";
      const permStr = state.permissions
        .map((r) => `${r.action}=${r.effect}`)
        .join(",");
      complete(
        sessionId,
        `pid=${process.pid};env=${process.env.PAMU_TEST_CUSTOM_ENV ?? ""};model=${modelStr};perm=${permStr}`,
      );
    } else if (prompt === "reasoning-and-tools") {
      const reasonBlock = { sessionID: sessionId, assistantMessageID: "asst_1", ordinal: 0 };
      emit("session.reasoning.started", reasonBlock);
      emit("session.reasoning.delta", { ...reasonBlock, delta: "Inspecting workspace " });
      emit("session.reasoning.delta", { ...reasonBlock, delta: "and running checks." });
      emit("session.reasoning.ended", {
        ...reasonBlock,
        text: "Inspecting workspace and running checks.",
      });

      // Tool 1: shell command with progress output and exit 0
      emit("session.tool.input.started", { sessionID: sessionId, id: "call_sh_ok", name: "shell" });
      emit("session.tool.called", {
        sessionID: sessionId,
        id: "call_sh_ok",
        name: "shell",
        input: { command: "echo ok" },
      });
      emit("session.tool.progress", {
        sessionID: sessionId,
        id: "call_sh_ok",
        delta: "ok\n",
      });
      emit("session.tool.success", {
        sessionID: sessionId,
        id: "call_sh_ok",
        content: [{ type: "text", text: "ok\n" }],
        metadata: { exit: 0 },
      });

      // Tool 2: shell command succeeding at transport level with non-zero exit code -> Failed
      emit("session.tool.input.started", { sessionID: sessionId, id: "call_sh_fail", name: "bash" });
      emit("session.tool.called", {
        sessionID: sessionId,
        id: "call_sh_fail",
        name: "bash",
        input: { command: "exit 2" },
      });
      emit("session.tool.success", {
        sessionID: sessionId,
        id: "call_sh_fail",
        content: [{ type: "text", text: "boom" }],
        metadata: { exit: 2 },
      });

      // Tool 3: MCP tool failure
      emit("session.tool.input.started", {
        sessionID: sessionId,
        id: "call_mcp",
        name: "mcp__github__get_issue",
      });
      emit("session.tool.called", {
        sessionID: sessionId,
        id: "call_mcp",
        name: "mcp__github__get_issue",
        input: { issue: 43 },
      });
      emit("session.tool.failed", {
        sessionID: sessionId,
        id: "call_mcp",
        error: { type: "error", message: "issue not found" },
      });

      // Tool 4: todowrite plan update
      emit("session.tool.called", {
        sessionID: sessionId,
        id: "call_todo",
        name: "todowrite",
        input: {
          todos: [
            { id: "t1", content: "Inspect adapter", status: "completed" },
            { id: "t2", content: "Run verification", status: "in_progress" },
          ],
        },
      });
      emit("session.tool.success", {
        sessionID: sessionId,
        id: "call_todo",
        content: [{ type: "text", text: "updated" }],
      });

      complete(sessionId, "all tools completed");
    } else if (prompt === "fail-rate-limit") {
      emit("session.execution.failed", {
        sessionID: sessionId,
        error: {
          type: "provider.rate-limit",
          status: 429,
          message: "Rate limit exceeded for key sk-ant-secret1234567890",
        },
      });
    } else if (prompt === "fail-html-none") {
      emit("session.execution.failed", {
        sessionID: sessionId,
        error: {
          type: "provider.unknown",
          status: 502,
          message: "<none>",
          response: { body: "<html><head><title>502 Bad Gateway</title></head></html>" },
        },
      });
    } else if (prompt === "perm-edit-inside") {
      state.pendingMode = "echo_decision";
      emit("permission.asked", {
        id: "perm_inside",
        sessionID: sessionId,
        action: "edit",
        resources: ["src/app.ts"],
      });
    } else if (prompt === "perm-edit-outside") {
      state.pendingMode = "echo_decision";
      emit("permission.asked", {
        id: "perm_outside",
        sessionID: sessionId,
        action: "edit",
        resources: ["../escape.txt"],
      });
    } else if (prompt === "perm-shell") {
      state.pendingMode = "echo_decision";
      emit("permission.asked", {
        id: "perm_shell",
        sessionID: sessionId,
        action: "shell",
        resources: ["rm -rf tmp"],
      });
    } else if (prompt.startsWith("inspect-attachments")) {
      const files = Array.isArray(body.files) ? body.files : [];
      complete(
        sessionId,
        JSON.stringify({
          text: prompt,
          filesCount: files.length,
          firstUriPrefix: files[0]?.uri?.slice(0, 22) ?? null,
          firstName: files[0]?.name ?? null,
        }),
      );
    } else {
      complete(sessionId, state.resumed ? "resumed" : "new");
    }
    return send(response, 200, { id: "prompt" });
  }

  const permReply = /^permission\/([^/]+)\/reply$/.exec(rest);
  if (permReply && request.method === "POST") {
    const state = getOrCreateSession(sessionId);
    const reqId = decodeURIComponent(permReply[1]);
    emit("permission.replied", { sessionID: sessionId, requestID: reqId });
    if (state.pendingMode === "round_trip") {
      if (body.decision !== "once") return send(response, 400, { message: "Expected once" });
      emit("form.created", {
        form: {
          id: "question",
          sessionID: sessionId,
          fields: [
            {
              key: "color",
              title: "Color",
              type: "string",
              options: [{ value: "blue", label: "Blue" }],
            },
          ],
        },
      });
      return send(response, 204);
    }
    if (state.pendingMode === "echo_decision") {
      complete(sessionId, `decision=${body.decision};msg=${body.message ?? ""}`);
      return send(response, 204);
    }
    return send(response, 204);
  }

  const formReply = /^form\/([^/]+)\/reply$/.exec(rest);
  if (formReply && request.method === "POST") {
    const formId = decodeURIComponent(formReply[1]);
    emit("form.replied", { sessionID: sessionId, formID: formId });
    complete(sessionId, String(body.answer?.color ?? "answered"));
    return send(response, 204);
  }

  const formCancel = /^form\/([^/]+)$/.exec(rest);
  if (formCancel && request.method === "DELETE") {
    const formId = decodeURIComponent(formCancel[1]);
    emit("form.cancelled", { sessionID: sessionId, formID: formId });
    complete(sessionId, "dismissed");
    return send(response, 204);
  }

  if (rest === "interrupt" && request.method === "POST") {
    emit("session.execution.interrupted", { sessionID: sessionId });
    return send(response, 200, { interrupted: true });
  }

  return send(response, 404, { message: "Not found" });
});

server.listen(port, "127.0.0.1", () => {
  const actualPort = server.address().port;
  if (process.argv.includes("--print-url")) {
    process.stdout.write(`http://127.0.0.1:${actualPort}\n`);
  }
});
