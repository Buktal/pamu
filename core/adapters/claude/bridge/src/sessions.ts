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

export type ClaudeListSessionsInput = {
  dir?: string | null;
  limit?: number | null;
  offset?: number | null;
};

export type ClaudeListedSession = {
  nativeSession: string;
  title: string | null;
  preview: string | null;
  workspacePath: string | null;
  updatedAt: number;
  createdAt: number | null;
  messageCount: number | null;
  modelId: string | null;
};

export type ClaudeReadHistoryInput = {
  nativeSession: string;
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
  nativeSession: string;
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
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") {
      const trimmed = record.text.trim();
      if (trimmed) chunks.push(trimmed);
    }
  }
  return chunks.join("\n").trim();
}

// Extracts compact tool-invocation summaries from an assistant content array without keeping raw outputs.
function extractToolSummaries(content: unknown): ClaudeImportedToolSummary[] {
  if (!Array.isArray(content)) return [];
  const results: ClaudeImportedToolSummary[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type !== "tool_use") continue;
    const toolName =
      typeof record.name === "string" && record.name.trim()
        ? record.name.trim()
        : "tool";
    const input =
      record.input && typeof record.input === "object"
        ? (record.input as Record<string, unknown>)
        : null;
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
    (block) =>
      block &&
      typeof block === "object" &&
      (block as Record<string, unknown>).type === "tool_result",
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
    const payload =
      entry.message && typeof entry.message === "object"
        ? (entry.message as Record<string, unknown>)
        : null;
    const content = payload?.content;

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
      nativeSession: item.sessionId.trim(),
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

// Reads normalized read-only history for one Claude native session via SDK `getSessionMessages`.
export async function runClaudeReadSessionHistory(
  input: ClaudeReadHistoryInput,
  deps: ClaudeSessionsDeps = DEFAULT_DEPS,
): Promise<ClaudeReadHistoryOutput> {
  const nativeSession = input.nativeSession?.trim() ?? "";
  if (!nativeSession) {
    throw new Error("缺少有效的 Claude 原生会话标识。");
  }
  const trimmedDir = input.dir?.trim();
  const options: GetSessionMessagesOptions = trimmedDir
    ? { dir: trimmedDir }
    : {};
  const messages = await deps.getSessionMessages(nativeSession, options);
  const turns = normalizeClaudeSessionMessages(messages);
  const title = turns[0]?.prompt ? compactSnippet(turns[0].prompt, 96) : null;
  return {
    nativeSession,
    title,
    workspacePath: trimmedDir ?? null,
    turns,
    truncated: false,
    omittedTurns: 0,
  };
}
