/**
 * Pure wire-protocol Zod boundary parsers and standalone CLI mode runners for the Claude Code SDK bridge.
 * Mirrors control commands (`initSession` and `ProviderCommand`) from `core/adapters/claude/src/runner.rs`.
 * Keeps `index.ts` restricted to process entry-point assembly and session lifecycle shutdown.
 */
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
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
import { probeStandaloneClaudeUsage } from "@/standalone/usage";
import { errorText, requireClaudeExecutable } from "./state";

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
      type: z.literal("steer"),
      turnId: z.string(),
      steerId: z.string(),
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
  executable: string | undefined,
  cwd = process.cwd(),
): Promise<boolean> {
  if (modeFlag === "--catalog") {
    return runStandaloneJson(async () => {
      const catalog = await probeStandaloneClaudeCatalog(
        requireClaudeExecutable(executable),
        cwd,
      );
      return { catalog };
    });
  }
  if (modeFlag === "--usage") {
    return runStandaloneJson(async () => {
      const quotaWindows = await probeStandaloneClaudeUsage(
        requireClaudeExecutable(executable),
        cwd,
      );
      return { quotaWindows };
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
