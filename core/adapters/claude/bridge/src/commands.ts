/**
 * Wire-protocol command handlers and standalone CLI mode runners for the Claude Code SDK bridge.
 * Keeps `index.ts` restricted to process entry-point assembly and lifecycle shutdown.
 */
import type {
  SDKUserMessage,
  PermissionMode as SdkPermissionMode,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderCommand as Command,
  PermissionMode,
} from "@pamu/contracts";
import { buildClaudeUserContent } from "./attachments";
import { probeStandaloneClaudeCatalog } from "./catalog";
import { buildProviderFailure } from "./classify";
import { buildClaudeCompactPrompt } from "./compaction";
import {
  ClaudeForkError,
  type ClaudeForkInput,
  runClaudeForkSession,
} from "./fork";
import { type ClaudeQueryPolicy, resolveClaudeQueryPolicy } from "./policy";
import {
  closeIdleQuery,
  openQuery,
  parseBridgeMcpServersObject,
} from "./query";
import {
  type ClaudeListSessionsInput,
  type ClaudeReadHistoryInput,
  runClaudeListSessions,
  runClaudeReadSessionHistory,
} from "./sessions";
import {
  dismissRequests,
  emit,
  errorText,
  executable,
  requests,
  runtime,
  session,
} from "./state";
import { createTurn, finish } from "./turns";

// Maps an effective Claude SDK permission mode back to Pamu's canonical PermissionMode.
function sdkPermissionModeToPamuMode(
  sdkMode: SdkPermissionMode,
): PermissionMode {
  switch (sdkMode) {
    case "bypassPermissions":
      return "full_access";
    case "acceptEdits":
      return "auto_edit";
    case "plan":
      return "read_only";
    default:
      return "ask";
  }
}

// Emits a structured notice whenever local/enterprise policy downgrades bypass mode.
function emitPermissionDowngradeNotice(
  turnId: string,
  requestedMode: PermissionMode,
  policy: ClaudeQueryPolicy,
) {
  if (!policy.downgradedFromBypass) return;
  emit({
    type: "notice",
    turnId,
    notice: {
      kind: "permission_downgraded",
      requestedMode,
      effectiveMode: sdkPermissionModeToPamuMode(policy.sdkPermissionMode),
    },
  });
}

// Dispatches one native `/compact` command onto the active Claude SDK query.
async function handleCompactCommand(
  command: Extract<Command, { type: "compact" }>,
) {
  if (runtime.active || runtime.closing) {
    const message = "Claude 正在处理另一轮请求，无法并发压缩上下文。";
    emit({ type: "compactionFailed", turnId: command.turnId, message });
    emit({
      type: "turnFinished",
      turnId: command.turnId,
      status: "failed",
      error: message,
      failure: buildProviderFailure({
        code: "internal_error",
        summary: message,
      }),
    });
    return;
  }
  try {
    const compactPrompt = buildClaudeCompactPrompt(command.customInstructions);
    const requestedMode = runtime.activePermissionMode;
    let resolvedPolicy: ClaudeQueryPolicy | undefined;
    let run = runtime.current;
    if (!run) {
      resolvedPolicy = await resolveClaudeQueryPolicy(
        {
          prompt: compactPrompt,
          permissionMode: requestedMode,
          modelId: runtime.activeModelId,
          reasoningEffort: runtime.activeReasoningEffort,
          attachments: [],
          references: [],
        },
        process.cwd(),
      );
      run = openQuery(resolvedPolicy);
    }
    runtime.active = createTurn(command.turnId, true);
    runtime.compaction.beginTurn(command.turnId, true);
    if (resolvedPolicy) {
      emitPermissionDowngradeNotice(
        command.turnId,
        requestedMode,
        resolvedPolicy,
      );
    }
    run.prompts.write({
      type: "user",
      message: { role: "user", content: compactPrompt },
      parent_tool_use_id: null,
      session_id: session() ?? "",
    } satisfies SDKUserMessage);
  } catch (error) {
    if (!runtime.active) {
      runtime.active = createTurn(command.turnId, true);
      runtime.compaction.beginTurn(command.turnId, true);
    }
    const message = errorText(error);
    runtime.compaction.finishManualTurnFailure(message);
    finish({
      status: "failed",
      error: message,
      failure: buildProviderFailure({ summary: message }),
    });
  }
}

// Dispatches one standard user prompt turn onto the active or newly opened Claude SDK query.
async function handleStartCommand(
  command: Extract<Command, { type: "start" }>,
) {
  if (runtime.active || runtime.closing) {
    const message = "Claude 正在处理另一轮请求。";
    emit({
      type: "turnFinished",
      turnId: command.turnId,
      status: "failed",
      error: message,
      failure: buildProviderFailure({
        code: "internal_error",
        summary: message,
      }),
    });
    return;
  }
  try {
    const policy = await resolveClaudeQueryPolicy(command.input, process.cwd());
    // Hot-switch model in place when only modelId changed; otherwise restart and resume the native session.
    if (runtime.current && runtime.current.policyKey !== policy.key) {
      if (runtime.current.basePolicyKey === policy.baseKey) {
        try {
          await runtime.current.handle.setModel(policy.modelId);
          runtime.current.modelId = policy.modelId;
          runtime.current.policyKey = policy.key;
        } catch {
          await closeIdleQuery(runtime.current);
        }
      } else {
        await closeIdleQuery(runtime.current);
      }
    }
    runtime.active = createTurn(command.turnId);
    runtime.compaction.beginTurn(command.turnId, false);
    runtime.activePermissionMode = policy.mode;
    runtime.activeModelId = command.input.modelId ?? null;
    runtime.activeReasoningEffort = command.input.reasoningEffort ?? null;
    emitPermissionDowngradeNotice(
      command.turnId,
      command.input.permissionMode,
      policy,
    );
    const userContent = await buildClaudeUserContent(
      command.input,
      runtime.pdfBudget,
    );
    const run = runtime.current ?? openQuery(policy);
    // Preserve native `/<cmd> [args]` verbatim at prompt start without prepending breaking prefixes.
    run.prompts.write({
      type: "user",
      message: { role: "user", content: userContent },
      parent_tool_use_id: null,
      session_id: session() ?? "",
    } satisfies SDKUserMessage);
  } catch (error) {
    if (!runtime.active) {
      runtime.active = createTurn(command.turnId);
    }
    const message = errorText(error);
    finish({
      status: "failed",
      error: message,
      failure: buildProviderFailure({ summary: message }),
    });
  }
}

export type BridgeControlCommand =
  | Command
  | {
      type: "initSession";
      permissionMode?: PermissionMode;
      modelId?: string | null;
      reasoningEffort?: string | null;
      mcpServers?: unknown;
    };

// Dispatches one wire-protocol command to the shared Claude bridge runtime.
export async function handleBridgeCommand(command: BridgeControlCommand) {
  switch (command.type) {
    case "initSession":
      if (command.permissionMode !== undefined) {
        runtime.activePermissionMode = command.permissionMode;
      }
      if (command.modelId !== undefined) {
        runtime.activeModelId = command.modelId ?? null;
      }
      if (command.reasoningEffort !== undefined) {
        runtime.activeReasoningEffort = command.reasoningEffort ?? null;
      }
      runtime.mcpServers = parseBridgeMcpServersObject(command.mcpServers);
      break;
    case "start":
      await handleStartCommand(command);
      break;
    case "compact":
      await handleCompactCommand(command);
      break;
    case "cancelSubagent":
      await runtime.subagents
        .cancelSubagent(command.nativeSubagentId)
        .catch(() => {
          // Cancellation is best-effort if the underlying task already settled.
        });
      break;
    case "respond":
      requests.get(command.requestId)?.(command.reply);
      break;
    case "interrupt":
      if (runtime.active?.id === command.turnId) {
        runtime.active.stopping = true;
        dismissRequests();
        runtime.current?.abort.abort();
      }
      break;
    case "shutdown":
      runtime.closing = true;
      break;
  }
}

// Reads all stdin UTF-8 content for standalone bridge subcommands.
async function readStdinText(): Promise<string> {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return raw.trim();
}

// Executes one standalone CLI subcommand mode when argv[3] matches, returning true if handled.
export async function tryRunStandaloneMode(
  modeFlag: string | undefined,
): Promise<boolean> {
  if (modeFlag === "--catalog") {
    try {
      if (!executable) throw new Error("缺少 Claude 可执行文件路径。");
      const catalog = await probeStandaloneClaudeCatalog(
        executable,
        process.cwd(),
      );
      process.stdout.write(`${JSON.stringify({ ok: true, catalog })}\n`);
      process.exit(0);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: errorText(error) })}\n`,
      );
      process.exit(1);
    }
  }
  if (modeFlag === "--fork-session") {
    try {
      const input = JSON.parse(await readStdinText()) as ClaudeForkInput;
      const result = await runClaudeForkSession(input);
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
      process.exit(0);
    } catch (error) {
      const kind = error instanceof ClaudeForkError ? error.kind : "protocol";
      process.stdout.write(
        `${JSON.stringify({ ok: false, kind, error: errorText(error) })}\n`,
      );
      process.exit(1);
    }
  }
  if (modeFlag === "--list-sessions") {
    try {
      const raw = await readStdinText();
      const input = (raw ? JSON.parse(raw) : {}) as ClaudeListSessionsInput;
      const sessions = await runClaudeListSessions(input);
      process.stdout.write(`${JSON.stringify({ ok: true, sessions })}\n`);
      process.exit(0);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: errorText(error) })}\n`,
      );
      process.exit(1);
    }
  }
  if (modeFlag === "--read-session-history") {
    try {
      const input = JSON.parse(await readStdinText()) as ClaudeReadHistoryInput;
      const history = await runClaudeReadSessionHistory(input);
      process.stdout.write(`${JSON.stringify({ ok: true, history })}\n`);
      process.exit(0);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: errorText(error) })}\n`,
      );
      process.exit(1);
    }
  }
  return false;
}
