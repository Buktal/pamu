// Permission and question interactions: bridges the SDK's canUseTool callback into wire-protocol interaction requests.
import { randomUUID } from "node:crypto";
import type {
  CanUseTool,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  InteractionReply,
  InteractionRequest,
  PermissionMode,
  Question,
} from "@pamu/contracts";
import { z } from "zod";
import { isClaudeReadOnlyTool } from "@/policy";
import { type BridgeEvent, MAX_PENDING_INTERACTION_REQUESTS } from "@/state";
import type { ClaudeSubagentTracker } from "@/subagents";
import type { Turn } from "./turns";

// Approval option IDs and built-in shell tool names shared between outgoing requests and reply validation.
const ALLOW_OPTION_ID = "allow";
const ALLOW_SESSION_OPTION_ID = "allow_session";
const CLAUDE_SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/** Instance-scoped runtime surface required by the SDK `canUseTool` hook. */
export interface InteractionHostContext {
  active: Turn | undefined;
  activePermissionMode: PermissionMode;
  closing: boolean;
  subagents: ClaudeSubagentTracker;
  requests: Map<string, (reply: InteractionReply) => void>;
  emit: (event: BridgeEvent) => void;
  markStarted: (turn: Turn) => void;
}

// Reply, interrupt, and shutdown are three racing settle paths; whichever arrives first settles the request.
export function collectReply(
  ctx: InteractionHostContext,
  request: InteractionRequest,
  signal: AbortSignal,
): Promise<InteractionReply> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ type: "dismiss" });
      return;
    }
    const dismiss = () => respond({ type: "dismiss" });
    const respond = (reply: InteractionReply) => {
      ctx.requests.delete(request.id);
      signal.removeEventListener("abort", dismiss);
      ctx.emit({ type: "interactionClosed", requestId: request.id });
      resolve(reply);
    };
    ctx.requests.set(request.id, respond);
    signal.addEventListener("abort", dismiss, { once: true });
    ctx.emit({ type: "interactionOpened", request });
  });
}

const askUserQuestionOptionSchema = z.object({
  label: z.string(),
  description: z.unknown().optional(),
});

const askUserQuestionItemSchema = z.object({
  question: z.string(),
  options: z.array(z.unknown()),
  multiSelect: z.unknown().optional(),
});

// Parses AskUserQuestion tool input into protocol questions via Zod, dropping malformed items.
function readQuestions(input: unknown): Question[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((rawItem, index) => {
    const parsedItem = askUserQuestionItemSchema.safeParse(rawItem);
    if (!parsedItem.success) return [];
    const options = parsedItem.data.options.flatMap(
      (rawOption, optionIndex) => {
        const parsedOption = askUserQuestionOptionSchema.safeParse(rawOption);
        if (!parsedOption.success) return [];
        return [
          {
            id: String(optionIndex),
            label: parsedOption.data.label,
            description:
              typeof parsedOption.data.description === "string"
                ? parsedOption.data.description
                : null,
          },
        ];
      },
    );
    return [
      {
        id: String(index),
        prompt: parsedItem.data.question,
        options,
        multiple: parsedItem.data.multiSelect === true,
        allowsText: true,
        sensitive: false,
        required: true,
      },
    ];
  });
}

// Deny result used when an interaction is rejected, capped, or closed.
function denied(message = "用户拒绝或关闭了这个请求。"): PermissionResult {
  return { behavior: "deny", message };
}

// Maps a settled `AskUserQuestion` reply back into an SDK permission result.
function mapQuestionReply(
  reply: InteractionReply,
  questions: readonly Question[],
  input: Record<string, unknown>,
  blocked: boolean,
): PermissionResult {
  if (reply.type !== "answer" || blocked) return denied();
  const answers: Record<string, string> = Object.create(null);
  for (const question of questions) {
    const answer = reply.answers[question.id];
    if (answer?.type === "text" && answer.text.trim()) {
      answers[question.prompt] = answer.text;
    } else if (answer?.type === "choices") {
      const labels = answer.optionIds.map(
        (id) => question.options.find((option) => option.id === id)?.label,
      );
      if (labels.length === 0 || labels.some((label) => label === undefined)) {
        return denied();
      }
      answers[question.prompt] = labels.join(", ");
    } else {
      return denied();
    }
  }
  return { behavior: "allow", updatedInput: { ...input, answers } };
}

// Builds typed approval options and optional shell command metadata for one `canUseTool` request.
function buildApprovalPayload(
  tool: string,
  input: Record<string, unknown>,
  canAllowSession: boolean,
) {
  const options = [
    {
      id: ALLOW_OPTION_ID,
      label: "允许一次",
      description: null,
      kind: "allowOnce" as const,
    },
    ...(canAllowSession
      ? [
          {
            id: ALLOW_SESSION_OPTION_ID,
            label: "本会话允许",
            description: null,
            kind: "allowAlways" as const,
          },
        ]
      : []),
    {
      id: "deny",
      label: "拒绝",
      description: null,
      kind: "denyOnce" as const,
    },
  ];
  const command =
    CLAUDE_SHELL_TOOLS.has(tool) &&
    typeof input.command === "string" &&
    input.command.trim().length > 0
      ? input.command.trim()
      : null;
  return { options, command };
}

// Builds an instance-scoped SDK `canUseTool` permission hook enforcing read-only mode and request caps.
export function createCanUseTool(ctx: InteractionHostContext): CanUseTool {
  return async (
    tool,
    input,
    {
      signal,
      agentID,
      blockedPath,
      suggestions,
      suppressAlwaysAllowRule,
      autoModeUnchecked,
    },
  ) => {
    const turn = ctx.active;
    if (!turn || turn.stopping || ctx.closing) return denied();
    if (ctx.requests.size >= MAX_PENDING_INTERACTION_REQUESTS) {
      return denied("当前待处理的交互请求已达上限，已拒绝新请求。");
    }
    ctx.markStarted(turn);
    const id = randomUUID();
    const subagentOrigin = ctx.subagents.beginInteraction(turn, id, agentID);
    if (tool === "AskUserQuestion") {
      const questions = readQuestions(input.questions);
      if (questions.length === 0) {
        ctx.subagents.endInteraction(turn, id);
        return denied();
      }
      let reply: InteractionReply;
      try {
        reply = await collectReply(
          ctx,
          {
            id,
            turnId: turn.id,
            kind: "question",
            questions,
            ...(subagentOrigin ? { subagentOrigin } : {}),
          },
          signal,
        );
      } finally {
        ctx.subagents.endInteraction(turn, id);
      }
      return mapQuestionReply(
        reply,
        questions,
        input,
        turn.stopping || ctx.closing,
      );
    }

    if (ctx.activePermissionMode === "read_only") {
      if (!isClaudeReadOnlyTool(tool)) {
        ctx.subagents.endInteraction(turn, id);
        return denied(
          "当前对话处于只读权限模式，无法修改文件或执行命令；如需写入或执行，请提示用户在输入框左下角切换权限模式（如「需确认」或「自动编辑」）。",
        );
      }
      if (!blockedPath && tool !== "WebFetch" && tool !== "WebSearch") {
        ctx.subagents.endInteraction(turn, id);
        return { behavior: "allow", updatedInput: input };
      }
    }

    const canAllowSession =
      Array.isArray(suggestions) &&
      suggestions.length > 0 &&
      !suppressAlwaysAllowRule &&
      !autoModeUnchecked;
    const { options, command } = buildApprovalPayload(
      tool,
      input,
      canAllowSession,
    );

    let reply: InteractionReply;
    try {
      reply = await collectReply(
        ctx,
        {
          id,
          turnId: turn.id,
          kind: "approval",
          title: tool,
          detail: JSON.stringify(input, null, 2),
          ...(command ? { command } : {}),
          options,
          ...(subagentOrigin ? { subagentOrigin } : {}),
        },
        signal,
      );
    } finally {
      ctx.subagents.endInteraction(turn, id);
    }
    if (turn.stopping || ctx.closing || reply.type !== "choose") {
      return denied();
    }
    if (reply.optionId === ALLOW_SESSION_OPTION_ID && canAllowSession) {
      return {
        behavior: "allow",
        updatedInput: input,
        updatedPermissions: suggestions,
      };
    }
    if (reply.optionId !== ALLOW_OPTION_ID) {
      return denied();
    }
    return { behavior: "allow", updatedInput: input };
  };
}
