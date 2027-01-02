import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const threadId = "fixture-thread";
let turnNumber = 0;
let turnId;
let resumed = false;
let resumeCount = 0;
let rejectNextInterrupt = false;

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function reply(id, result) {
  send({ id, result });
}

function notify(method, params) {
  send({ method, params: { threadId, ...params } });
}

function complete(text) {
  const item = { type: "agentMessage", id: "agent-message", text };
  notify("item/agentMessage/delta", { turnId, itemId: item.id, delta: text });
  notify("item/completed", { turnId, item });
  notify("turn/completed", { turn: { id: turnId, status: "completed", items: [item] } });
}

function emitStructuredScenario() {
  const reasoningItem = {
    type: "reasoning",
    id: "rs-1",
    summary: ["Checking workspace tests."],
    content: [],
  };
  notify("item/started", { turnId, item: { type: "reasoning", id: "rs-1", summary: [], content: [] } });
  notify("item/reasoning/summaryTextDelta", { turnId, itemId: "rs-1", delta: "Checking " });
  notify("item/reasoning/summaryTextDelta", { turnId, itemId: "rs-1", delta: "workspace tests." });
  notify("item/completed", { turnId, item: reasoningItem });

  notify("turn/plan/updated", {
    turnId,
    explanation: "Execute build and inspect changes",
    plan: [
      { step: "Inspect files", status: "completed" },
      { step: "Run cargo test", status: "inProgress" },
      { step: "Summarize results", status: "pending" },
    ],
  });

  const cmdOk = {
    type: "commandExecution",
    id: "cmd-ok",
    command: "cargo test --quiet",
    cwd: "/workspace",
    status: "completed",
    exitCode: 0,
    aggregatedOutput: "running 2 tests\nok\n",
  };
  notify("item/started", { turnId, item: { ...cmdOk, status: "inProgress", exitCode: null, aggregatedOutput: null } });
  notify("item/commandExecution/outputDelta", { turnId, itemId: "cmd-ok", delta: "running 2 tests\n" });
  notify("item/commandExecution/outputDelta", { turnId, itemId: "cmd-ok", delta: "ok\n" });
  notify("item/completed", { turnId, item: cmdOk });

  const cmdFail = {
    type: "commandExecution",
    id: "cmd-fail",
    command: "cargo clippy",
    status: "failed",
    exitCode: 101,
    aggregatedOutput: "error: unused variable\n",
  };
  notify("item/started", { turnId, item: { ...cmdFail, status: "inProgress", exitCode: null, aggregatedOutput: null } });
  notify("item/commandExecution/outputDelta", { turnId, itemId: "cmd-fail", delta: "error: unused variable\n" });
  notify("item/completed", { turnId, item: cmdFail });

  const fileChange = {
    type: "fileChange",
    id: "fc-1",
    status: "completed",
    changes: [
      { path: "src/main.rs", kind: { type: "update" }, diff: "+println!(\"hi\");" },
      { path: "src/lib.rs", kind: "update" },
    ],
  };
  notify("item/started", { turnId, item: { ...fileChange, status: "inProgress" } });
  notify("item/fileChange/outputDelta", { turnId, itemId: "fc-1", delta: "Applied patch to 2 files\n" });
  notify("item/completed", { turnId, item: fileChange });

  const mcpCall = {
    type: "mcpToolCall",
    id: "mcp-1",
    server: "linear",
    tool: "list_issues",
    status: "completed",
    arguments: { team: "PAMU" },
    result: { count: 4 },
  };
  notify("item/started", { turnId, item: { ...mcpCall, status: "inProgress", result: null } });
  notify("item/completed", { turnId, item: mcpCall });

  const webSearch = {
    type: "webSearch",
    id: "web-1",
    query: "rust tokio select",
    status: "completed",
    results: [{ title: "tokio::select", url: "https://tokio.rs" }],
  };
  notify("item/started", { turnId, item: { ...webSearch, status: "inProgress", results: null } });
  notify("item/completed", { turnId, item: webSearch });

  const msg = { type: "agentMessage", id: "msg-1", text: "All Codex items replayed." };
  notify("item/agentMessage/delta", { turnId, itemId: msg.id, delta: msg.text });
  notify("item/completed", { turnId, item: msg });
  notify("turn/completed", {
    turn: {
      id: turnId,
      status: "completed",
      items: [reasoningItem, cmdOk, cmdFail, fileChange, mcpCall, webSearch, msg],
    },
  });
}

function emitFailureScenario() {
  const err = {
    message: "Too many requests from upstream",
    codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
    additionalDetails: "Retry-After: 5s",
  };
  notify("error", { turnId, error: err, willRetry: false });
  notify("turn/completed", { turn: { id: turnId, status: "failed", error: err, items: [] } });
}

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.170.0");
} else if (process.argv.includes("login") && process.argv.includes("status")) {
  const mode = process.env.PAMU_CODEX_AUTH_MODE ?? "chatgpt";
  if (mode === "fallback-logged-in") {
    console.log("Logged in using ChatGPT");
  } else if (mode === "fallback-unauthenticated") {
    console.error("Not logged in");
    process.exit(1);
  } else {
    console.error("Unable to determine status");
    process.exit(1);
  }
} else {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const { id, method, params, result } = JSON.parse(line);
    switch (method) {
      case "initialize":
        if (process.env.CODEX_TEST_HANG_INIT === "1") {
          break;
        }
        reply(id, { userAgent: "Codex fixture" });
        break;
      case "account/read": {
        const codexHome = process.env.CODEX_HOME;
        const authFile = codexHome ? join(codexHome, "auth.json") : null;
        if (authFile && existsSync(authFile)) {
          const parsed = JSON.parse(readFileSync(authFile, "utf8"));
          reply(id, parsed);
          break;
        }
        const mode = process.env.PAMU_CODEX_AUTH_MODE ?? "chatgpt";
        if (mode === "chatgpt") {
          reply(id, {
            account: { type: "chatgpt", planType: "plus", email: "dev@example.com" },
            requiresOpenaiAuth: true,
          });
        } else if (mode === "unauthenticated") {
          reply(id, { account: null, requiresOpenaiAuth: true });
        } else if (mode === "unknown") {
          reply(id, { account: null, requiresOpenaiAuth: false });
        } else {
          send({ id, error: { code: -32601, message: "Method not found" } });
        }
        break;
      }
      case "account/rateLimits/read": {
        const codexHome = process.env.CODEX_HOME;
        const rateLimitsFile = codexHome ? join(codexHome, "rate-limits.json") : null;
        if (rateLimitsFile && existsSync(rateLimitsFile)) {
          const parsed = JSON.parse(readFileSync(rateLimitsFile, "utf8"));
          reply(id, parsed);
          break;
        }
        const mode = process.env.PAMU_CODEX_RATE_LIMITS_MODE ?? "main-and-sub";
        if (mode === "main-and-sub") {
          const mainLimit = {
            limitId: "codex",
            primary: { usedPercent: 38, windowDurationMins: 300, resetsAt: 1893456000 },
            secondary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1894060800 },
          };
          reply(id, {
            rateLimits: mainLimit,
            rateLimitsByLimitId: {
              codex: mainLimit,
              codex_spark: {
                limitId: "codex_spark",
                primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1893456999 },
              },
            },
          });
        } else if (mode === "sub-only") {
          reply(id, {
            rateLimits: {
              limitId: "codex_spark",
              primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: 1893456999 },
            },
          });
        } else if (mode === "hang") {
          // Intentionally hold request open to exercise cancellation/timeout cleanup.
        } else {
          send({ id, error: { code: -32601, message: "Method not found" } });
        }
        break;
      }
      case "model/list":
        if (!params?.cursor) {
          reply(id, {
            data: [
              {
                model: "gpt-5.4",
                displayName: "GPT-5.4",
                description: "Flagship Codex model",
                inputModalities: ["text", "image"],
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "medium" },
                  { reasoningEffort: "high" },
                ],
              },
            ],
            nextCursor: "page-2",
          });
        } else {
          reply(id, {
            data: [
              {
                model: "gpt-5.4-mini",
                displayName: "GPT-5.4 Mini",
                description: "Fast lightweight model",
                inputModalities: ["text"],
                defaultReasoningEffort: "low",
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "medium" },
                ],
              },
            ],
            nextCursor: null,
          });
        }
        break;
      case "thread/resume":
        if (process.env.CODEX_TEST_HANG_RESUME === "1") {
          break;
        }
        if (params.threadId !== threadId) throw new Error("Resume must reuse the original ID");
        resumed = true;
        resumeCount += 1;
        reply(id, { thread: { id: threadId } });
        break;
      case "thread/start":
        reply(id, { thread: { id: threadId } });
        break;
      case "thread/list": {
        const cwd = params?.cwd ?? process.cwd();
        if (params?.cursor === "page-2") {
          reply(id, {
            data: [
              {
                id: "codex-native-2",
                title: "Page 2 Codex Session",
                preview: "Investigate timeout",
                cwd,
                updatedAt: 1730000100000,
                createdAt: 1730000050000,
                turnCount: 1,
                model: "gpt-5.4-mini",
              },
            ],
            nextCursor: null,
          });
        } else {
          reply(id, {
            data: [
              {
                id: "codex-native-1",
                title: "Refactor runtime storage",
                preview: "Add SQLite migration",
                cwd,
                updatedAt: 1730000200000,
                createdAt: 1730000150000,
                turnCount: 3,
                model: "gpt-5.4",
              },
              {
                id: "codex-subagent-ignored",
                title: "Child subagent",
                parentThreadId: "codex-native-1",
                cwd,
                updatedAt: 1730000250000,
              },
              {
                id: "codex-ephemeral-ignored",
                title: "Temp scratchpad",
                ephemeral: true,
                cwd,
                updatedAt: 1730000260000,
              },
            ],
            nextCursor: "page-2",
          });
        }
        break;
      }
      case "thread/read":
        if (params.threadId === "missing-thread") {
          send({ id, error: { code: -32004, message: "Thread not found" } });
        } else {
          reply(id, {
            thread: {
              id: params.threadId,
              title: "Refactor runtime storage",
              cwd: process.cwd(),
              turns: [
                {
                  id: "native-turn-1",
                  status: "completed",
                  items: [
                    { type: "userMessage", text: "Inspect Cargo.toml" },
                    { type: "commandExecution", command: "cargo check" },
                    { type: "agentMessage", text: "Checked workspace manifest." },
                  ],
                },
                {
                  id: "native-turn-2",
                  status: "completed",
                  items: [
                    { type: "userMessage", text: "Add schema migration" },
                    { type: "fileChange", path: "core/runtime/src/storage/schema.rs" },
                    { type: "agentMessage", text: "Migration added cleanly." },
                  ],
                },
                {
                  id: "native-turn-3",
                  status: "completed",
                  items: [
                    { type: "userMessage", text: "Run tests" },
                    { type: "agentMessage", text: "All tests pass." },
                  ],
                },
              ],
            },
          });
        }
        break;
      case "thread/fork": {
        if (params.threadId === "missing-thread") {
          send({ id, error: { code: -32004, message: "Thread not found" } });
          break;
        }
        const cutoff = params.lastTurnId ? `at-${params.lastTurnId}` : "full";
        const cwdTag = params.cwd ? `:cwd=${params.cwd}` : "";
        reply(id, {
          thread: {
            id: `${params.threadId}-fork-${cutoff}`,
            title: params.title ?? `forked${cwdTag}`,
          },
        });
        break;
      }
      case "turn/start": {
        if (params.threadId !== threadId) throw new Error("Unexpected thread");
        const prompt = params.input[0].text;
        turnId = "turn-" + ++turnNumber;
        const turn = { id: turnId, status: "inProgress" };
        if (prompt === "early-interrupt") {
          rejectNextInterrupt = true;
          setTimeout(() => {
            reply(id, { turn });
            notify("turn/started", { turn });
          }, 80);
          break;
        }
        notify("turn/started", { turn });
        reply(id, { turn });
        if (prompt === "approve") {
          send({
            id: "approval",
            method: "item/commandExecution/requestApproval",
            params: { threadId, turnId, command: "echo fixture", availableDecisions: ["accept", "cancel"] },
          });
        } else if (prompt === "inspect-env") {
          complete(
            JSON.stringify({
              codexHome: process.env.CODEX_HOME ?? null,
              customTag: process.env.PAMU_CODEX_CUSTOM_TAG ?? null,
              argv: process.argv.slice(2),
            }),
          );
        } else if (prompt === "inspect-policy") {
          complete(
            JSON.stringify({
              approvalPolicy: params.approvalPolicy ?? null,
              sandboxPolicy: params.sandboxPolicy ?? null,
              model: params.model ?? null,
              effort: params.effort ?? null,
              resumeCount,
            }),
          );
        } else if (prompt.startsWith("/inspect-attachments")) {
          complete(
            JSON.stringify({
              input: params.input.map((item) => ({
                type: item.type,
                text: item.type === "text" ? item.text : null,
                urlPrefix:
                  item.type === "image" && typeof item.url === "string"
                    ? item.url.slice(0, 32)
                    : null,
                urlLen:
                  item.type === "image" && typeof item.url === "string"
                    ? item.url.length
                    : 0,
              })),
            }),
          );
        } else if (prompt.startsWith("/")) {
          complete(`VERBATIM:${prompt}`);
        } else if (prompt === "structured") {
          emitStructuredScenario();
        } else if (prompt === "rate-limits") {
          send({
            method: "account/rateLimits/updated",
            params: {
              rateLimits: {
                primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1893456000 },
              },
            },
          });
          complete("rate-limits-ok");
        } else if (prompt === "fail") {
          emitFailureScenario();
        } else if (prompt !== "interrupt") {
          complete(resumed ? "resumed" : "new");
        }
        break;
      }
      case "thread/compact/start": {
        if (params.threadId !== threadId) throw new Error("Unexpected thread for compact");
        turnId = "turn-" + ++turnNumber;
        reply(id, {});
        notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
        notify("item/started", { turnId, item: { type: "contextCompaction", id: "cmp-1" } });
        // Emit 0-token noise and mid-compaction noise that the adapter must filter out.
        notify("thread/tokenUsage/updated", {
          turnId,
          tokenUsage: {
            total: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
            last: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
            modelContextWindow: 258400,
          },
        });
        notify("item/completed", {
          turnId,
          item: { type: "contextCompaction", id: "cmp-1", summary: "Compacted Codex context." },
        });
        notify("thread/tokenUsage/updated", {
          turnId,
          tokenUsage: {
            total: { totalTokens: 14200, inputTokens: 12000, cachedInputTokens: 1500, outputTokens: 700 },
            last: { totalTokens: 14200, inputTokens: 12000, cachedInputTokens: 1500, outputTokens: 700 },
            modelContextWindow: 258400,
          },
        });
        notify("turn/completed", { turn: { id: turnId, status: "completed", items: [] } });
        break;
      }
      case "turn/interrupt":
        if (params.turnId !== turnId) throw new Error("Interrupt must use the native turn ID");
        if (rejectNextInterrupt) {
          rejectNextInterrupt = false;
          send({ id, error: { code: -32001, message: "Turn already completing" } });
        } else {
          reply(id, {});
        }
        notify("turn/completed", { turn: { id: turnId, status: "interrupted", items: [] } });
        break;
      case undefined:
        if (id === "approval" && result?.decision === "accept") {
          send({
            id: "question",
            method: "item/tool/requestUserInput",
            params: {
              threadId,
              turnId,
              questions: [{ id: "choice", question: "Pick a fixture", options: [
                { label: "Red", description: "Red fixture" },
                { label: "Blue", description: "Blue fixture" },
              ] }],
            },
          });
        } else if (id === "question") {
          complete(result.answers.choice.answers[0]);
        }
        break;
    }
  }
}
