// Claude Code native session forking via the official Agent SDK `forkSession` and `getSessionMessages`
// APIs. Resolves optional 1-based turn ordinals into exact message UUID cutoffs without mutating
// any workspace files on disk.
import {
  type ForkSessionOptions,
  type ForkSessionResult,
  forkSession,
  type GetSessionMessagesOptions,
  getSessionMessages,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";

import { z } from "zod";
import { isToolResultOnlyUserMessage } from "./sessions";

const forkMessagePayloadSchema = z.object({
  content: z.unknown().optional(),
});

export type ClaudeForkInput = {
  sourceNativeSession: string;
  workspace: string;
  targetWorkspace?: string | null;
  upToTurnOrdinal?: number | null;
  upToNativeRef?: string | null;
  title?: string | null;
};

export type ClaudeForkOutput = {
  nativeSession: string;
  title: string | null;
};

export type ClaudeForkDeps = {
  forkSession: (
    sessionId: string,
    options?: ForkSessionOptions,
  ) => Promise<ForkSessionResult>;
  getSessionMessages: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
};

export class ClaudeForkError extends Error {
  readonly kind: "not_found" | "unsupported" | "protocol";

  constructor(kind: "not_found" | "unsupported" | "protocol", message: string) {
    super(message);
    this.kind = kind;
  }
}

const DEFAULT_DEPS: ClaudeForkDeps = {
  forkSession,
  getSessionMessages,
};

// Resolves a 1-based logical turn ordinal into the inclusive message UUID at the end of that turn.
export function resolveClaudeTurnCutoffMessageId(
  messages: readonly SessionMessage[],
  upToTurnOrdinal: number,
): string | null {
  if (!Number.isInteger(upToTurnOrdinal) || upToTurnOrdinal < 1) {
    return null;
  }

  let currentTurn = 0;
  let cutoffUuid: string | null = null;

  for (const entry of messages) {
    // Only consider top-level main-session user/assistant records (ignore subagent/system records).
    if (
      entry.parent_tool_use_id !== null &&
      entry.parent_tool_use_id !== undefined
    ) {
      continue;
    }
    const parsedMessage = forkMessagePayloadSchema.safeParse(entry.message);
    const messageRecord = parsedMessage.success ? parsedMessage.data : null;
    if (entry.type === "user") {
      if (isToolResultOnlyUserMessage(messageRecord?.content)) {
        if (currentTurn === upToTurnOrdinal && entry.uuid.trim().length > 0) {
          cutoffUuid = entry.uuid;
        }
        continue;
      }
      currentTurn += 1;
      if (currentTurn > upToTurnOrdinal) {
        break;
      }
      if (currentTurn === upToTurnOrdinal && entry.uuid.trim().length > 0) {
        cutoffUuid = entry.uuid;
      }
    } else if (entry.type === "assistant") {
      if (currentTurn === upToTurnOrdinal && entry.uuid.trim().length > 0) {
        cutoffUuid = entry.uuid;
      }
    }
  }

  return cutoffUuid;
}

// Executes one standalone Claude native session fork via the Agent SDK, resolving turn-level cutoffs when requested.
export async function runClaudeForkSession(
  input: ClaudeForkInput,
  deps: ClaudeForkDeps = DEFAULT_DEPS,
): Promise<ClaudeForkOutput> {
  const sourceNativeSession = input.sourceNativeSession?.trim() ?? "";
  if (!sourceNativeSession) {
    throw new ClaudeForkError(
      "not_found",
      "源线程缺少有效的 Claude 原生会话标识。",
    );
  }
  const workspace = input.workspace?.trim() ?? "";
  if (!workspace) {
    throw new ClaudeForkError(
      "protocol",
      "缺少源工作区路径，无法执行 Claude 会话分叉。",
    );
  }

  let upToMessageId = input.upToNativeRef?.trim() || undefined;
  if (!upToMessageId && input.upToTurnOrdinal != null) {
    const messages = await deps.getSessionMessages(sourceNativeSession, {
      dir: workspace,
    });
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new ClaudeForkError(
        "not_found",
        `未能从 Claude 原生会话 ${sourceNativeSession} 读取历史消息，无法定位第 ${input.upToTurnOrdinal} 轮。`,
      );
    }
    const resolved = resolveClaudeTurnCutoffMessageId(
      messages,
      input.upToTurnOrdinal,
    );
    if (!resolved) {
      throw new ClaudeForkError(
        "not_found",
        `未在 Claude 原生会话 ${sourceNativeSession} 中找到第 ${input.upToTurnOrdinal} 轮对应的消息边界。`,
      );
    }
    upToMessageId = resolved;
  }

  const options: ForkSessionOptions = { dir: workspace };
  if (upToMessageId) {
    options.upToMessageId = upToMessageId;
  }
  const trimmedTitle = input.title?.trim();
  if (trimmedTitle) {
    options.title = trimmedTitle;
  }

  let result: ForkSessionResult;
  try {
    result = await deps.forkSession(sourceNativeSession, options);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const lowered = detail.toLowerCase();
    if (
      lowered.includes("not found") ||
      lowered.includes("invalid sessionid")
    ) {
      throw new ClaudeForkError("not_found", detail);
    }
    throw new ClaudeForkError("protocol", detail);
  }

  const forkedId = result?.sessionId?.trim() ?? "";
  if (!forkedId || forkedId === sourceNativeSession) {
    throw new ClaudeForkError(
      "protocol",
      "Claude SDK 未返回独立的新原生会话 ID。",
    );
  }

  return {
    nativeSession: forkedId,
    title: trimmedTitle ?? null,
  };
}
