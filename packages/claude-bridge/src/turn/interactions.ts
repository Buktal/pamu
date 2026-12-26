// Permission and question interactions: bridges the SDK's canUseTool callback into wire-protocol interaction requests.
import { randomUUID } from "node:crypto";
import type {
  CanUseTool,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  InteractionReply,
  InteractionRequest,
  Question,
} from "@pamu/contracts";
import { z } from "zod";
import { isClaudeReadOnlyTool } from "@/policy";
import { emit, requests, runtime } from "@/state";
import { markStarted } from "./turns";

// The approval option ID builds the request and validates the reply; one shared constant keeps the two literals from drifting.
const ALLOW_OPTION_ID = "allow";

// Reply, interrupt, and shutdown are three racing settle paths; whichever arrives first settles the request, deregistering the callback and broadcasting interactionClosed.
function collectReply(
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
      requests.delete(request.id);
      signal.removeEventListener("abort", dismiss);
      emit({ type: "interactionClosed", requestId: request.id });
      resolve(reply);
    };
    requests.set(request.id, respond);
    signal.addEventListener("abort", dismiss, { once: true });
    emit({ type: "interactionOpened", request });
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

// Deny result used when an interaction is rejected or closed.
function denied(message = "用户拒绝或关闭了这个请求。"): PermissionResult {
  return { behavior: "deny", message };
}

// SDK permission hook: enforces read-only hard denial, forwards approvals/questions as interaction requests,
// and maps replies back to SDK permission results.
export const canUseTool: CanUseTool = async (
  tool,
  input,
  { signal, agentID, blockedPath },
) => {
  const turn = runtime.active;
  if (!turn || turn.stopping || runtime.closing) return denied();
  markStarted(turn);
  const id = randomUUID();
  const subagentOrigin = runtime.subagents.beginInteraction(turn, id, agentID);
  if (tool === "AskUserQuestion") {
    const questions = readQuestions(input.questions);
    if (questions.length === 0) {
      runtime.subagents.endInteraction(turn, id);
      return denied();
    }
    let reply: InteractionReply;
    try {
      reply = await collectReply(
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
      runtime.subagents.endInteraction(turn, id);
    }
    if (reply.type !== "answer" || turn.stopping || runtime.closing)
      return denied();
    const answers: Record<string, string> = Object.create(null);
    for (const question of questions) {
      const answer = reply.answers[question.id];
      if (answer?.type === "text" && answer.text.trim()) {
        answers[question.prompt] = answer.text;
      } else if (answer?.type === "choices") {
        const labels = answer.optionIds.map(
          (id) => question.options.find((option) => option.id === id)?.label,
        );
        if (labels.length === 0 || labels.some((label) => label === undefined))
          return denied();
        answers[question.prompt] = labels.join(", ");
      } else {
        return denied();
      }
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  // Hard-deny every non-read-only tool in `read_only` mode without prompting the user.
  if (runtime.activePermissionMode === "read_only") {
    if (!isClaudeReadOnlyTool(tool)) {
      runtime.subagents.endInteraction(turn, id);
      return denied(
        "当前对话处于只读权限模式，无法修改文件或执行命令；如需写入或执行，请提示用户在输入框左下角切换权限模式（如「需确认」或「自动编辑」）。",
      );
    }
    // Auto-allow in-workspace read-only tools; out-of-workspace `blockedPath` reads and
    // external web fetches fall through to interactive user approval.
    if (!blockedPath && tool !== "WebFetch" && tool !== "WebSearch") {
      runtime.subagents.endInteraction(turn, id);
      return { behavior: "allow", updatedInput: input };
    }
  }

  let reply: InteractionReply;
  try {
    reply = await collectReply(
      {
        id,
        turnId: turn.id,
        kind: "approval",
        title: tool,
        detail: JSON.stringify(input, null, 2),
        options: [
          { id: ALLOW_OPTION_ID, label: "允许一次", description: null },
          { id: "deny", label: "拒绝", description: null },
        ],
        ...(subagentOrigin ? { subagentOrigin } : {}),
      },
      signal,
    );
  } finally {
    runtime.subagents.endInteraction(turn, id);
  }
  if (
    reply.type !== "choose" ||
    reply.optionId !== ALLOW_OPTION_ID ||
    turn.stopping ||
    runtime.closing
  ) {
    return denied();
  }
  return { behavior: "allow", updatedInput: input };
};
