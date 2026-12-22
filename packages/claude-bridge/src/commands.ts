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
  InteractionReply,
  PermissionMode,
  QuestionAnswer,
  TurnAttachmentMeta,
  TurnInput,
  WorkspaceReference,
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

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "read_only",
  "ask",
  "auto_edit",
  "full_access",
]);

// Verifies that an unknown parsed JSON payload is a plain object record.
function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

// Parses a raw JSON payload and validates that the root value is an object record.
function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  return expectRecord(parsed, label);
}

// Extracts a required string field from a validated JSON object record.
function expectStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`${label}.${key} must be a string.`);
  }
  return value;
}

// Extracts an optional nullable string field from a validated JSON object record.
function expectOptionalNullableString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | null | undefined {
  const value = record[key];
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  throw new Error(`${label}.${key} must be a string or null.`);
}

// Extracts an optional nullable finite number field from a validated JSON object record.
function expectOptionalNullableNumber(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number | null | undefined {
  const value = record[key];
  if (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  throw new Error(`${label}.${key} must be a finite number or null.`);
}

// Validates a permission mode enum value at the bridge wire boundary.
function expectPermissionMode(value: unknown, label: string): PermissionMode {
  if (
    typeof value === "string" &&
    VALID_PERMISSION_MODES.has(value as PermissionMode)
  ) {
    return value as PermissionMode;
  }
  throw new Error(`${label} must be a valid PermissionMode.`);
}

// Validates a serialized TurnInput payload at the bridge stdin boundary.
function expectTurnInput(value: unknown): TurnInput {
  const record = expectRecord(value, "start.input");
  const prompt = expectStringField(record, "prompt", "start.input");
  const attachments = record.attachments;
  const references = record.references;
  if (!Array.isArray(attachments) || !Array.isArray(references)) {
    throw new Error("start.input attachments and references must be arrays.");
  }
  return {
    prompt,
    attachments: attachments as TurnAttachmentMeta[],
    references: references as WorkspaceReference[],
    permissionMode: expectPermissionMode(
      record.permissionMode,
      "start.input.permissionMode",
    ),
    modelId:
      expectOptionalNullableString(record, "modelId", "start.input") ?? null,
    reasoningEffort:
      expectOptionalNullableString(record, "reasoningEffort", "start.input") ??
      null,
  };
}

// Validates a serialized InteractionReply payload at the bridge stdin boundary.
function expectInteractionReply(value: unknown): InteractionReply {
  const record = expectRecord(value, "respond.reply");
  switch (record.type) {
    case "choose":
      return {
        type: "choose",
        optionId: expectStringField(record, "optionId", "respond.reply"),
      };
    case "answer": {
      const answers = expectRecord(record.answers, "respond.reply.answers");
      return {
        type: "answer",
        answers: answers as Record<string, QuestionAnswer>,
      };
    }
    case "dismiss":
      return { type: "dismiss" };
    default:
      throw new Error("respond.reply.type is not a valid InteractionReply.");
  }
}

// Parses and validates one line-delimited stdin command for the Claude bridge.
export function parseBridgeControlCommand(raw: string): BridgeControlCommand {
  const record = parseJsonRecord(raw, "bridge command");
  const type = expectStringField(record, "type", "bridge command");
  switch (type) {
    case "initSession":
      return {
        type: "initSession",
        permissionMode:
          record.permissionMode === undefined
            ? undefined
            : expectPermissionMode(
                record.permissionMode,
                "initSession.permissionMode",
              ),
        modelId: expectOptionalNullableString(record, "modelId", "initSession"),
        reasoningEffort: expectOptionalNullableString(
          record,
          "reasoningEffort",
          "initSession",
        ),
        mcpServers: record.mcpServers,
      };
    case "start":
      return {
        type: "start",
        turnId: expectStringField(record, "turnId", "start"),
        input: expectTurnInput(record.input),
      };
    case "compact":
      return {
        type: "compact",
        turnId: expectStringField(record, "turnId", "compact"),
        customInstructions:
          expectOptionalNullableString(
            record,
            "customInstructions",
            "compact",
          ) ?? null,
      };
    case "cancelSubagent":
      return {
        type: "cancelSubagent",
        nativeSubagentId: expectStringField(
          record,
          "nativeSubagentId",
          "cancelSubagent",
        ),
      };
    case "respond":
      return {
        type: "respond",
        requestId: expectStringField(record, "requestId", "respond"),
        reply: expectInteractionReply(record.reply),
      };
    case "interrupt":
      return {
        type: "interrupt",
        turnId: expectStringField(record, "turnId", "interrupt"),
      };
    case "shutdown":
      return { type: "shutdown" };
    default:
      throw new Error(`Unsupported bridge command type: ${type}`);
  }
}

// Parses and validates standalone `--fork-session` JSON input from stdin.
export function parseClaudeForkInput(raw: string): ClaudeForkInput {
  const record = parseJsonRecord(raw, "fork-session input");
  return {
    sourceNativeSession: expectStringField(
      record,
      "sourceNativeSession",
      "fork-session input",
    ),
    workspace: expectStringField(record, "workspace", "fork-session input"),
    targetWorkspace: expectOptionalNullableString(
      record,
      "targetWorkspace",
      "fork-session input",
    ),
    upToTurnOrdinal: expectOptionalNullableNumber(
      record,
      "upToTurnOrdinal",
      "fork-session input",
    ),
    upToNativeRef: expectOptionalNullableString(
      record,
      "upToNativeRef",
      "fork-session input",
    ),
    title: expectOptionalNullableString(record, "title", "fork-session input"),
  };
}

// Parses and validates standalone `--list-sessions` JSON input from stdin.
export function parseClaudeListSessionsInput(
  raw: string,
): ClaudeListSessionsInput {
  if (!raw) return {};
  const record = parseJsonRecord(raw, "list-sessions input");
  return {
    dir: expectOptionalNullableString(record, "dir", "list-sessions input"),
    limit: expectOptionalNullableNumber(record, "limit", "list-sessions input"),
    offset: expectOptionalNullableNumber(
      record,
      "offset",
      "list-sessions input",
    ),
  };
}

// Parses and validates standalone `--read-session-history` JSON input from stdin.
export function parseClaudeReadHistoryInput(
  raw: string,
): ClaudeReadHistoryInput {
  const record = parseJsonRecord(raw, "read-session-history input");
  return {
    nativeSession: expectStringField(
      record,
      "nativeSession",
      "read-session-history input",
    ),
    dir: expectOptionalNullableString(
      record,
      "dir",
      "read-session-history input",
    ),
  };
}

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
      const input = parseClaudeForkInput(await readStdinText());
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
      const input = parseClaudeListSessionsInput(await readStdinText());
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
      const input = parseClaudeReadHistoryInput(await readStdinText());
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
