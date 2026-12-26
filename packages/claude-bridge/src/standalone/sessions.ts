// Claude Code native session discovery (`listSessions`) and read-only history extraction
// (`getSessionMessages`) via the official Claude Agent SDK. Normalizes messages into Pamu's
// `NativeSessionSummary` and `ImportedTurnRecord` shapes while excluding sidechain/subagent
// messages and raw tool outputs.
import {
  type GetSessionMessagesOptions,
  getSessionMessages,
  type ListSessionsOptions,
  listSessions,
  type SDKSessionInfo,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  NATIVE_SESSION_IMPORT_MAX_BYTES,
  NATIVE_SESSION_IMPORT_MAX_TURNS,
} from "@pamu/contracts";
import { z } from "zod";

// Reserve headroom inside the 4 MiB NDJSON bridge stdout limit (`core/adapters/support/src/stdio.rs`)
// for the JSON response envelope and field escaping so oversized sessions truncate cleanly in-process.
const HISTORY_WIRE_ENVELOPE_RESERVE_BYTES = 16 * 1024;
// Mirrors `MAX_IMPORTED_TOOLS_PER_TURN` in `core/provider-api/src/session_ops.rs`.
const MAX_BRIDGE_TOOL_SUMMARIES_PER_TURN = 64;

const jsonObjectSchema = z.record(z.string(), z.unknown());
const toolUseBlockSchema = z.object({
  type: z.literal("tool_use"),
  name: z.unknown().optional(),
  input: z.unknown().optional(),
});
const textBlockSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});
const toolResultBlockSchema = z.object({
  type: z.literal("tool_result"),
});
export const messagePayloadSchema = z.object({
  content: z.unknown().optional(),
});

export type ClaudeListSessionsInput = {
  dir?: string | null;
  limit?: number | null;
  offset?: number | null;
};

export type ClaudeListedSession = {
  nativeSessionId: string;
  title: string | null;
  preview: string | null;
  workspacePath: string | null;
  updatedAt: number;
  createdAt: number | null;
  messageCount: number | null;
  modelId: string | null;
};

export type ClaudeReadHistoryInput = {
  nativeSessionId: string;
  dir?: string | null;
};

export type ClaudeImportedToolSummary = {
  toolName: string;
  title: string;
  summary: string | null;
};

export type ClaudeImportedTurn = {
  prompt: string;
  response: string;
  toolSummaries: ClaudeImportedToolSummary[];
  nativeTurnRef: string | null;
  startedAt: number | null;
  completedAt: number | null;
};

export type ClaudeReadHistoryOutput = {
  nativeSessionId: string;
  title: string | null;
  workspacePath: string | null;
  turns: ClaudeImportedTurn[];
  truncated: boolean;
  omittedTurns: number;
};

export type ClaudeSessionsDeps = {
  listSessions: (options?: ListSessionsOptions) => Promise<SDKSessionInfo[]>;
  getSessionMessages: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
};

const DEFAULT_DEPS: ClaudeSessionsDeps = {
  listSessions,
  getSessionMessages,
};

// Compacts arbitrary text into a single-line bounded preview snippet.
function compactSnippet(
  raw: string | undefined,
  maxChars: number,
): string | null {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

// Extracts plain text from an Anthropic message `content` field (string or content-block array).
function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const chunks: string[] = [];
  for (const block of content) {
    const parsed = textBlockSchema.safeParse(block);
    if (!parsed.success) continue;
    const trimmed = parsed.data.text.trim();
    if (trimmed) chunks.push(trimmed);
  }
  return chunks.join("\n").trim();
}

// Extracts compact tool-invocation summaries from an assistant content array without keeping raw outputs.
function extractToolSummaries(content: unknown): ClaudeImportedToolSummary[] {
  if (!Array.isArray(content)) return [];
  const results: ClaudeImportedToolSummary[] = [];
  for (const block of content) {
    const parsed = toolUseBlockSchema.safeParse(block);
    if (!parsed.success) continue;
    const toolName =
      typeof parsed.data.name === "string" && parsed.data.name.trim()
        ? parsed.data.name.trim()
        : "tool";
    const parsedInput = jsonObjectSchema.safeParse(parsed.data.input);
    const input = parsedInput.success ? parsedInput.data : null;
    const detailCandidate =
      (typeof input?.command === "string" && input.command) ||
      (typeof input?.file_path === "string" && input.file_path) ||
      (typeof input?.path === "string" && input.path) ||
      (typeof input?.pattern === "string" && input.pattern) ||
      (typeof input?.description === "string" && input.description) ||
      (typeof input?.query === "string" && input.query) ||
      "";
    const summary = compactSnippet(detailCandidate, 120);
    results.push({
      toolName,
      title: summary ? `${toolName}: ${summary}` : toolName,
      summary,
    });
  }
  return results;
}

// Returns whether a top-level user message carries only tool results rather than a user prompt turn.
export function isToolResultOnlyUserMessage(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (block) => toolResultBlockSchema.safeParse(block).success,
  );
}

// Converts SDK `SessionMessage[]` into ordered read-only Pamu `ImportedTurnRecord` entries.
export function normalizeClaudeSessionMessages(
  messages: readonly SessionMessage[],
): ClaudeImportedTurn[] {
  const turns: ClaudeImportedTurn[] = [];
  let current: ClaudeImportedTurn | null = null;

  for (const entry of messages) {
    // Skip subagent/sidechain records so only the main conversation branch is imported.
    if (
      (entry.parent_tool_use_id !== null &&
        entry.parent_tool_use_id !== undefined) ||
      (entry.parent_agent_id !== null && entry.parent_agent_id !== undefined)
    ) {
      continue;
    }
    const parsedPayload = messagePayloadSchema.safeParse(entry.message);
    const content = parsedPayload.success
      ? parsedPayload.data.content
      : undefined;

    if (entry.type === "user") {
      if (isToolResultOnlyUserMessage(content)) {
        continue;
      }
      const prompt = extractTextFromContent(content);
      if (!prompt) continue;
      if (current) {
        turns.push(current);
      }
      current = {
        prompt,
        response: "",
        toolSummaries: [],
        nativeTurnRef: entry.uuid?.trim() || null,
        startedAt: null,
        completedAt: null,
      };
    } else if (entry.type === "assistant") {
      const responseText = extractTextFromContent(content);
      const tools = extractToolSummaries(content);
      if (!responseText && tools.length === 0) {
        continue;
      }
      if (!current) {
        current = {
          prompt: "",
          response: "",
          toolSummaries: [],
          nativeTurnRef: entry.uuid?.trim() || null,
          startedAt: null,
          completedAt: null,
        };
      }
      if (responseText) {
        current.response = current.response
          ? `${current.response}\n\n${responseText}`
          : responseText;
      }
      if (tools.length > 0) {
        current.toolSummaries.push(...tools);
      }
      if (entry.uuid?.trim()) {
        current.nativeTurnRef = entry.uuid.trim();
      }
    }
  }

  if (current) {
    turns.push(current);
  }
  return turns;
}

// Lists native Claude Code sessions via the official Agent SDK `listSessions` API.
export async function runClaudeListSessions(
  input: ClaudeListSessionsInput,
  deps: ClaudeSessionsDeps = DEFAULT_DEPS,
): Promise<ClaudeListedSession[]> {
  const options: ListSessionsOptions = {
    includeWorktrees: false,
  };
  const trimmedDir = input.dir?.trim();
  if (trimmedDir) {
    options.dir = trimmedDir;
  }
  if (typeof input.limit === "number" && input.limit > 0) {
    options.limit = Math.min(Math.floor(input.limit), 500);
  }
  if (typeof input.offset === "number" && input.offset > 0) {
    options.offset = Math.floor(input.offset);
  }

  const sessions = await deps.listSessions(options);
  return sessions
    .filter(
      (item) =>
        typeof item?.sessionId === "string" && item.sessionId.trim().length > 0,
    )
    .map((item) => ({
      nativeSessionId: item.sessionId.trim(),
      title: compactSnippet(
        item.customTitle ?? item.summary ?? item.firstPrompt,
        96,
      ),
      preview: compactSnippet(item.firstPrompt ?? item.summary, 160),
      workspacePath: item.cwd?.trim() || null,
      updatedAt:
        typeof item.lastModified === "number" &&
        Number.isFinite(item.lastModified)
          ? Math.trunc(item.lastModified)
          : Date.now(),
      createdAt:
        typeof item.createdAt === "number" && Number.isFinite(item.createdAt)
          ? Math.trunc(item.createdAt)
          : null,
      messageCount: null,
      modelId: null,
    }));
}

// Truncates a UTF-8 string cleanly to at most `maxBytes` bytes without splitting surrogate pairs.
function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  if (maxBytes <= 0 || raw.length === 0) return "";
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  let low = 0;
  let high = raw.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    let end = mid;
    const code = raw.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff && end < raw.length) {
      end -= 1;
    }
    if (Buffer.byteLength(raw.slice(0, end), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return raw.slice(0, end);
}

// Measures the serialized UTF-8 byte cost of one turn (plus array comma overhead) over the JSON pipe.
function serializedTurnBytes(turn: ClaudeImportedTurn): number {
  return Buffer.byteLength(JSON.stringify(turn), "utf8") + 1;
}

// Clamps one oversized turn so its JSON-serialized wire footprint fits strictly within `maxBytes`.
function clampSingleTurnToWireBudget(
  turn: ClaudeImportedTurn,
  maxBytes: number,
): ClaudeImportedTurn {
  const base: ClaudeImportedTurn = {
    prompt: "",
    response: "",
    toolSummaries: [],
    nativeTurnRef: turn.nativeTurnRef,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
  };
  const available = Math.max(0, maxBytes - serializedTurnBytes(base));
  // Shrinks text geometrically (0.8x per step) so JSON-escaped characters still fit inside `budget`.
  const fitField = (text: string, budget: number): string => {
    let candidate = truncateUtf8Bytes(text, budget);
    while (
      candidate.length > 0 &&
      Buffer.byteLength(JSON.stringify(candidate), "utf8") - 2 > budget
    ) {
      candidate = truncateUtf8Bytes(
        candidate,
        Math.floor(Buffer.byteLength(candidate, "utf8") * 0.8),
      );
    }
    return candidate;
  };
  const promptBudget = Math.floor(available / 2);
  const prompt = fitField(turn.prompt, promptBudget);
  const usedPrompt = Buffer.byteLength(JSON.stringify(prompt), "utf8") - 2;
  const response = fitField(turn.response, Math.max(0, available - usedPrompt));
  return { ...base, prompt, response };
}

// Applies the ADR 0014 recent-turns and 4 MiB cumulative budget on the bridge read side so large
// sessions stay strictly within the 4 MiB bridge stdout frame ceiling and report accurate omission counts.
export function applyClaudeHistoryBudget(
  turns: readonly ClaudeImportedTurn[],
  maxTurns: number = NATIVE_SESSION_IMPORT_MAX_TURNS,
  maxBytes: number = NATIVE_SESSION_IMPORT_MAX_BYTES -
    HISTORY_WIRE_ENVELOPE_RESERVE_BYTES,
): {
  turns: ClaudeImportedTurn[];
  truncated: boolean;
  omittedTurns: number;
} {
  if (turns.length === 0) {
    return { turns: [], truncated: false, omittedTurns: 0 };
  }
  if (maxTurns <= 0 || maxBytes <= 0) {
    return { turns: [], truncated: true, omittedTurns: turns.length };
  }

  const keptRev: ClaudeImportedTurn[] = [];
  let usedBytes = 0;
  let truncated = false;

  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (keptRev.length >= maxTurns) {
      truncated = true;
      break;
    }
    const rawTurn = turns[index];
    const normalizedTurn: ClaudeImportedTurn =
      rawTurn.toolSummaries.length > MAX_BRIDGE_TOOL_SUMMARIES_PER_TURN
        ? {
            ...rawTurn,
            toolSummaries: rawTurn.toolSummaries.slice(
              0,
              MAX_BRIDGE_TOOL_SUMMARIES_PER_TURN,
            ),
          }
        : rawTurn;
    if (normalizedTurn !== rawTurn) {
      truncated = true;
    }
    const cost = serializedTurnBytes(normalizedTurn);
    if (usedBytes + cost > maxBytes) {
      if (keptRev.length === 0) {
        keptRev.push(clampSingleTurnToWireBudget(normalizedTurn, maxBytes));
      }
      truncated = true;
      break;
    }
    usedBytes += cost;
    keptRev.push(normalizedTurn);
  }

  keptRev.reverse();
  return {
    turns: keptRev,
    truncated,
    omittedTurns: turns.length - keptRev.length,
  };
}

// Reads normalized read-only history for one Claude native session via SDK `getSessionMessages`.
export async function runClaudeReadSessionHistory(
  input: ClaudeReadHistoryInput,
  deps: ClaudeSessionsDeps = DEFAULT_DEPS,
): Promise<ClaudeReadHistoryOutput> {
  const nativeSessionId = input.nativeSessionId?.trim() ?? "";
  if (!nativeSessionId) {
    throw new Error("缺少有效的 Claude 原生会话标识。");
  }
  const trimmedDir = input.dir?.trim();
  const options: GetSessionMessagesOptions = trimmedDir
    ? { dir: trimmedDir }
    : {};
  const messages = await deps.getSessionMessages(nativeSessionId, options);
  const allTurns = normalizeClaudeSessionMessages(messages);
  const title = allTurns[0]?.prompt
    ? compactSnippet(allTurns[0].prompt, 96)
    : null;
  const budgeted = applyClaudeHistoryBudget(allTurns);
  return {
    nativeSessionId,
    title,
    workspacePath: trimmedDir ?? null,
    turns: budgeted.turns,
    truncated: budgeted.truncated,
    omittedTurns: budgeted.omittedTurns,
  };
}
