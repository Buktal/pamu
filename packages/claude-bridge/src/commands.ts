/**
 * Wire-protocol command handlers and standalone CLI mode runners for the Claude Code SDK bridge.
 * Keeps `index.ts` restricted to process entry-point assembly and lifecycle shutdown.
 */
import type {
  McpServerConfig,
  SDKUserMessage,
  PermissionMode as SdkPermissionMode,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderCommand as Command,
  InteractionReply,
  PermissionMode,
  QuestionAnswer,
  SkillReference,
  TurnAttachmentMeta,
  TurnInput,
  WorkspaceReference,
} from "@pamu/contracts";
import { z } from "zod";
import { probeStandaloneClaudeCatalog } from "@/standalone/catalog";
import {
  ClaudeForkError,
  type ClaudeForkInput,
  runClaudeForkSession,
} from "@/standalone/fork";
import {
  type ClaudeListSessionsInput,
  type ClaudeReadHistoryInput,
  runClaudeListSessions,
  runClaudeReadSessionHistory,
} from "@/standalone/sessions";
import { buildClaudeCompactPrompt } from "@/turn/compaction";
import { createTurn, finish } from "@/turn/turns";
import { buildClaudeUserContent } from "./attachments";
import { type ClaudeQueryPolicy, resolveClaudeQueryPolicy } from "./policy";
import { closeIdleQuery, openQuery } from "./query";
import {
  dismissRequests,
  emit,
  errorText,
  executable,
  requests,
  runtime,
  session,
} from "./state";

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
      rawErrorCode: "internal_error",
      rawErrorMessage: message,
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
          skills: [],
          handoffContext: null,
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
      failure: { rawErrorMessage: message },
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
      rawErrorCode: "internal_error",
      rawErrorMessage: message,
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
      failure: { rawErrorMessage: message },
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
      mcpServers?: Record<string, McpServerConfig> | null;
    };

/** Maximum UTF-8 byte payload accepted on stdin for standalone bridge CLI subcommands (4 MiB). */
export const MAX_STANDALONE_STDIN_BYTES = 4 * 1024 * 1024;

const optionalNullableStringSchema = z.string().nullable().optional();
const defaultedNullableStringSchema = z.string().nullable().default(null);
const optionalNullableNumberSchema = z.number().finite().nullable().optional();

const bridgeMcpServerConfigSchema: z.ZodType<McpServerConfig> =
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("stdio"),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
    }),
    z.object({
      type: z.literal("http"),
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
    }),
    z.object({
      type: z.literal("sse"),
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
    }),
  ]);

const bridgeMcpServersSchema: z.ZodType<
  Record<string, McpServerConfig> | null | undefined
> = z
  .record(
    z
      .string()
      .refine(
        (key) => key.trim().length > 0,
        "MCP server name must not be blank",
      ),
    bridgeMcpServerConfigSchema,
  )
  .nullable()
  .optional();

const permissionModeSchema: z.ZodType<PermissionMode> = z.enum([
  "read_only",
  "ask",
  "auto_edit",
  "full_access",
]);

const turnAttachmentMetaSchema: z.ZodType<TurnAttachmentMeta> = z.object({
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().finite().nonnegative(),
  source: z.enum(["picker", "drop", "paste", "oversized_text"]),
  delivery: z.enum(["inline_image", "inline_pdf", "path_reference"]),
  claimedPath: z.string().nullable(),
  thumbnailDataUrl: z.string().nullable(),
});

const workspaceReferenceSchema: z.ZodType<WorkspaceReference> = z.object({
  relativePath: z.string(),
  label: z.string(),
  kind: z.enum(["file", "directory"]),
});

const skillReferenceSchema: z.ZodType<SkillReference> = z.object({
  name: z.string(),
  path: defaultedNullableStringSchema,
  resolvedPath: optionalNullableStringSchema,
  userInvocationOnly: z.boolean().default(false),
});

const turnInputSchema: z.ZodType<TurnInput> = z.object({
  prompt: z.string(),
  attachments: z.array(turnAttachmentMetaSchema),
  references: z.array(workspaceReferenceSchema),
  skills: z.array(skillReferenceSchema).default([]),
  handoffContext: defaultedNullableStringSchema,
  permissionMode: permissionModeSchema,
  modelId: defaultedNullableStringSchema,
  reasoningEffort: defaultedNullableStringSchema,
});

const questionAnswerSchema: z.ZodType<QuestionAnswer> = z.discriminatedUnion(
  "type",
  [
    z.object({ type: z.literal("choices"), optionIds: z.array(z.string()) }),
    z.object({ type: z.literal("text"), text: z.string() }),
  ],
);

const interactionReplySchema: z.ZodType<InteractionReply> =
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("choose"), optionId: z.string() }),
    z.object({
      type: z.literal("answer"),
      answers: z.record(z.string(), questionAnswerSchema),
    }),
    z.object({ type: z.literal("dismiss") }),
  ]);

const bridgeControlCommandSchema: z.ZodType<BridgeControlCommand> =
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("initSession"),
      permissionMode: permissionModeSchema.optional(),
      modelId: optionalNullableStringSchema,
      reasoningEffort: optionalNullableStringSchema,
      mcpServers: bridgeMcpServersSchema,
    }),
    z.object({
      type: z.literal("start"),
      turnId: z.string(),
      input: turnInputSchema,
    }),
    z.object({
      type: z.literal("compact"),
      turnId: z.string(),
      customInstructions: defaultedNullableStringSchema,
    }),
    z.object({
      type: z.literal("cancelSubagent"),
      nativeSubagentId: z.string(),
    }),
    z.object({
      type: z.literal("respond"),
      requestId: z.string(),
      reply: interactionReplySchema,
    }),
    z.object({ type: z.literal("interrupt"), turnId: z.string() }),
    z.object({ type: z.literal("shutdown") }),
  ]);

const claudeForkInputSchema: z.ZodType<ClaudeForkInput> = z.object({
  sourceNativeSessionId: z.string(),
  workspace: z.string(),
  targetWorkspace: optionalNullableStringSchema,
  upToTurnOrdinal: optionalNullableNumberSchema,
  upToNativeRef: optionalNullableStringSchema,
  title: optionalNullableStringSchema,
});

const claudeListSessionsInputSchema: z.ZodType<ClaudeListSessionsInput> =
  z.object({
    dir: optionalNullableStringSchema,
    limit: optionalNullableNumberSchema,
    offset: optionalNullableNumberSchema,
  });

const claudeReadHistoryInputSchema: z.ZodType<ClaudeReadHistoryInput> =
  z.object({
    nativeSessionId: z.string(),
    dir: optionalNullableStringSchema,
  });

// Parses raw JSON text and validates it against a Zod boundary schema with structured errors.
function parseBoundaryJson<T>(
  raw: string,
  schema: z.ZodType<T>,
  label: string,
): T {
  const parsed: unknown = JSON.parse(raw);
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `.${issue.path.join(".")}` : "";
    throw new Error(`${label}${path}: ${issue?.message ?? "invalid payload"}`);
  }
  return result.data;
}

// Parses and validates one line-delimited stdin command for the Claude bridge.
export function parseBridgeControlCommand(raw: string): BridgeControlCommand {
  return parseBoundaryJson(raw, bridgeControlCommandSchema, "bridge command");
}

// Parses and validates standalone `--fork-session` JSON input from stdin.
export function parseClaudeForkInput(raw: string): ClaudeForkInput {
  return parseBoundaryJson(raw, claudeForkInputSchema, "fork-session input");
}

// Parses and validates standalone `--list-sessions` JSON input from stdin.
export function parseClaudeListSessionsInput(
  raw: string,
): ClaudeListSessionsInput {
  if (!raw) return {};
  return parseBoundaryJson(
    raw,
    claudeListSessionsInputSchema,
    "list-sessions input",
  );
}

// Parses and validates standalone `--read-session-history` JSON input from stdin.
export function parseClaudeReadHistoryInput(
  raw: string,
): ClaudeReadHistoryInput {
  return parseBoundaryJson(
    raw,
    claudeReadHistoryInputSchema,
    "read-session-history input",
  );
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
      runtime.mcpServers =
        command.mcpServers && Object.keys(command.mcpServers).length > 0
          ? command.mcpServers
          : undefined;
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

// Reads UTF-8 text from an async byte/string stream while enforcing a hard byte ceiling.
export async function readBoundedStreamText(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  maxBytes = MAX_STANDALONE_STDIN_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error(
        `Standalone bridge stdin exceeded maximum limit of ${maxBytes} bytes`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8").trim();
}

// Reads bounded stdin UTF-8 content for standalone bridge subcommands.
async function readStdinText(): Promise<string> {
  return readBoundedStreamText(process.stdin, MAX_STANDALONE_STDIN_BYTES);
}

// Writes `payload` to stdout and waits for drain/finish before exiting so >64 KiB JSON never truncates.
async function writeStdoutAndExit(
  payload: string,
  code: number,
): Promise<never> {
  await new Promise<void>((resolve) => {
    process.stdout.write(payload, () => resolve());
  });
  process.exit(code);
}

// Runs one standalone JSON CLI subcommand, flushes its structured envelope to stdout, and exits.
async function runStandaloneJson(
  work: () => Promise<Record<string, unknown>>,
  formatError?: (error: unknown) => Record<string, unknown>,
): Promise<never> {
  try {
    const payload = await work();
    return await writeStdoutAndExit(
      `${JSON.stringify({ ok: true, ...payload })}\n`,
      0,
    );
  } catch (error) {
    const extra = formatError ? formatError(error) : {};
    return await writeStdoutAndExit(
      `${JSON.stringify({ ok: false, ...extra, error: errorText(error) })}\n`,
      1,
    );
  }
}

// Executes one standalone CLI subcommand mode when argv[3] matches, returning true if handled.
export async function tryRunStandaloneMode(
  modeFlag: string | undefined,
): Promise<boolean> {
  if (modeFlag === "--catalog") {
    return runStandaloneJson(async () => {
      if (!executable) throw new Error("缺少 Claude 可执行文件路径。");
      const catalog = await probeStandaloneClaudeCatalog(
        executable,
        process.cwd(),
      );
      return { catalog };
    });
  }
  if (modeFlag === "--fork-session") {
    return runStandaloneJson(
      async () => {
        const input = parseClaudeForkInput(await readStdinText());
        return { result: await runClaudeForkSession(input) };
      },
      (error) => ({
        kind: error instanceof ClaudeForkError ? error.kind : "protocol",
      }),
    );
  }
  if (modeFlag === "--list-sessions") {
    return runStandaloneJson(async () => {
      const input = parseClaudeListSessionsInput(await readStdinText());
      return { sessions: await runClaudeListSessions(input) };
    });
  }
  if (modeFlag === "--read-session-history") {
    return runStandaloneJson(async () => {
      const input = parseClaudeReadHistoryInput(await readStdinText());
      return { history: await runClaudeReadSessionHistory(input) };
    });
  }
  return false;
}
