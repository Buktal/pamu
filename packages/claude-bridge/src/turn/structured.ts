// Structured event translation for Claude Code SDK messages: reasoning blocks, tool call
// lifecycles, plan updates, and delegation of nested subagent streams (`parent_tool_use_id !== null`).
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKToolProgressMessage,
  SDKToolUseSummaryMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
} from "@anthropic-ai/claude-agent-sdk";
import { emit, runtime } from "@/state";
import {
  asRecord,
  compactTitle,
  extractToolResultText,
  formatPayload,
} from "@/util";
import {
  countNonEmptySnapshotBlocks,
  ensureNonEmptyStreamKey,
} from "./blockDeduper";
import {
  type ClaudeMessageUsageLike,
  extractAssistantContextTokens,
  mergeClaudeStreamUsage,
  parseClaudeMessageUsage,
} from "./compaction";
import {
  addBlockText,
  appendBoundedBlockTrack,
  diffBoundedBlockTrack,
  MAX_REASONING_BUFFER_CHARS,
  markStarted,
  type Turn,
} from "./turns";

export type StreamBlockState =
  | { kind: "text"; itemId: string | null }
  | { kind: "thinking"; itemId: string | null }
  | { kind: "tool_use"; callId: string; toolName: string; jsonChunks: string };

export type TrackedToolCall = {
  callId: string;
  toolName: string;
  inputText: string | null;
  summaryTitle: string | null;
  planApplied: boolean;
  completed: boolean;
};

/** Upper bound on in-memory partial JSON input chunks buffered per streamed tool_use block before waiting for the final block. */
const MAX_TOOL_INPUT_BUFFER_CHARS = 64 * 1024;

// Appends reasoning text for an item, emitting `reasoningDelta` only for non-empty increments.
function addReasoningText(turn: Turn, itemId: string, text: string) {
  if (!text) return;
  markStarted(turn);
  turn.reasoningBlocks.set(
    itemId,
    appendBoundedBlockTrack(
      turn.reasoningBlocks.get(itemId),
      text,
      MAX_REASONING_BUFFER_CHARS,
    ),
  );
  emit({ type: "reasoningDelta", turnId: turn.id, itemId, text });
}

// Marks a reasoning item complete and emits `reasoningCompleted` once if any text was streamed.
function completeReasoning(turn: Turn, itemId: string) {
  if (turn.completedReasoning.has(itemId)) return;
  if (!turn.reasoningBlocks.has(itemId)) return;
  turn.completedReasoning.set(itemId, true);
  emit({ type: "reasoningCompleted", turnId: turn.id, itemId });
}

// Applies Claude's task/todo tools to the session plan tracker and emits `planUpdated` once per call.
function maybeEmitPlanUpdate(
  turn: Turn,
  tracked: TrackedToolCall,
  input: Record<string, unknown> | undefined,
) {
  if (tracked.planApplied) return;
  const steps = runtime.plan.applyToolUse(tracked.toolName, input);
  if (!steps) return;
  tracked.planApplied = true;
  markStarted(turn);
  emit({
    type: "planUpdated",
    turnId: turn.id,
    explanation: null,
    steps,
  });
}

// Emits `toolCallStarted` once per callId, recording its initial metadata on the active turn.
function ensureToolCallStarted(
  turn: Turn,
  callId: string,
  toolName: string,
  input: Record<string, unknown> | undefined,
): TrackedToolCall {
  const existing = turn.toolCalls.get(callId);
  if (existing) return existing;

  const inputText = formatPayload(input);
  const tracked: TrackedToolCall = {
    callId,
    toolName,
    inputText,
    summaryTitle: null,
    planApplied: false,
    completed: false,
  };
  turn.toolCalls.set(callId, tracked);
  markStarted(turn);
  emit({
    type: "toolCallStarted",
    turnId: turn.id,
    callId,
    rawToolName: toolName,
    rawInput: input ?? null,
  });
  maybeEmitPlanUpdate(turn, tracked, input);
  runtime.subagents.registerAgentToolCall(turn, callId, toolName, input);
  return tracked;
}

// Updates a previously started tool call once its complete JSON input becomes available.
function updateToolCallFromInput(
  turn: Turn,
  callId: string,
  toolName: string,
  input: Record<string, unknown> | undefined,
) {
  const tracked = ensureToolCallStarted(turn, callId, toolName, input);
  if (!input) return;

  const nextInput = formatPayload(input);
  if (nextInput !== tracked.inputText) {
    tracked.inputText = nextInput;
    emit({
      type: "toolCallUpdated",
      turnId: turn.id,
      callId,
      rawToolName: tracked.toolName,
      rawInput: input,
      title: null,
      status: null,
    });
  }
  maybeEmitPlanUpdate(turn, tracked, input);
  runtime.subagents.registerAgentToolCall(
    turn,
    callId,
    tracked.toolName,
    input,
  );
}

// Records the active assistant model ID from non-synthetic SDK frames for context-window matching.
function recordAssistantModel(turn: Turn, rawModel: unknown) {
  if (typeof rawModel !== "string") return;
  const trimmed = rawModel.trim();
  if (trimmed.length > 0 && trimmed !== "<synthetic>") {
    turn.lastAssistantModel = trimmed;
  }
}

// Records and reports merged streaming usage for the active assistant message ID.
function recordStreamUsage(
  turn: Turn,
  messageId: string,
  rawUsage: ClaudeMessageUsageLike | undefined,
  reset: boolean,
) {
  if (!rawUsage) {
    if (reset) turn.streamUsage = null;
    return;
  }
  const prev =
    !reset && turn.streamUsage?.messageId === messageId
      ? turn.streamUsage.usage
      : null;
  const merged = mergeClaudeStreamUsage(prev, rawUsage);
  turn.streamUsage = { messageId, usage: merged };
  const tokens = extractAssistantContextTokens(merged);
  if (tokens !== null) {
    turn.lastAssistantContextTokens = tokens;
    runtime.compaction.reportContextUsage(tokens);
  }
}

// Lazily ensures a stream block key exists once non-empty text or thinking content arrives.
function ensureStreamBlockKey(
  turn: Turn,
  index: number,
  kind: "text" | "thinking",
): string {
  return ensureNonEmptyStreamKey({
    deduper: turn.blockDeduper,
    streamBlocks: turn.streamBlocks,
    index,
    messageId: turn.messageId ?? turn.id,
    kind,
    createEntry: (itemId) => ({ kind, itemId }),
  });
}

// Translates top-level Anthropic streaming events (text, thinking, tool_use, and message usage frames).
export function handleStreamEvent(
  turn: Turn,
  message: SDKPartialAssistantMessage,
) {
  // Delegate nested subagent frames to the structured subagent tracker without leaking into main thread prose.
  if (message.parent_tool_use_id !== null) {
    runtime.subagents.consumeNestedStreamEvent(turn, message);
    return;
  }
  const event = message.event;
  if (event.type === "message_start") {
    const startMessage = asRecord(event.message);
    const messageId =
      typeof startMessage?.id === "string" && startMessage.id.length > 0
        ? startMessage.id
        : turn.id;
    turn.messageId = messageId;
    turn.streamBlocks.clear();
    recordAssistantModel(turn, startMessage?.model);
    recordStreamUsage(
      turn,
      messageId,
      parseClaudeMessageUsage(startMessage?.usage),
      true,
    );
    return;
  }
  if (event.type === "message_delta") {
    const deltaUsage = parseClaudeMessageUsage(asRecord(event)?.usage);
    recordStreamUsage(turn, turn.messageId ?? turn.id, deltaUsage, false);
    return;
  }
  if (event.type === "content_block_start") {
    const block = event.content_block;
    if (block.type === "text") {
      if (block.text.length > 0) {
        const key = ensureStreamBlockKey(turn, event.index, "text");
        addBlockText(turn, key, block.text);
      } else {
        turn.streamBlocks.set(event.index, { kind: "text", itemId: null });
      }
    } else if (block.type === "thinking") {
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        const key = ensureStreamBlockKey(turn, event.index, "thinking");
        addReasoningText(turn, key, block.thinking);
      } else {
        turn.streamBlocks.set(event.index, { kind: "thinking", itemId: null });
      }
    } else if (block.type === "tool_use") {
      const input = asRecord(block.input);
      turn.streamBlocks.set(event.index, {
        kind: "tool_use",
        callId: block.id,
        toolName: block.name,
        jsonChunks: "",
      });
      ensureToolCallStarted(turn, block.id, block.name, input);
    }
    return;
  }
  if (event.type === "content_block_delta") {
    const delta = event.delta;
    if (delta.type === "text_delta" && delta.text.length > 0) {
      const key = ensureStreamBlockKey(turn, event.index, "text");
      addBlockText(turn, key, delta.text);
    } else if (delta.type === "thinking_delta") {
      const thinking = asRecord(delta)?.thinking;
      if (typeof thinking === "string" && thinking.length > 0) {
        const key = ensureStreamBlockKey(turn, event.index, "thinking");
        addReasoningText(turn, key, thinking);
      }
    } else if (delta.type === "input_json_delta") {
      const active = turn.streamBlocks.get(event.index);
      if (
        active?.kind === "tool_use" &&
        typeof delta.partial_json === "string" &&
        active.jsonChunks.length < MAX_TOOL_INPUT_BUFFER_CHARS
      ) {
        const remaining =
          MAX_TOOL_INPUT_BUFFER_CHARS - active.jsonChunks.length;
        active.jsonChunks += delta.partial_json.slice(0, remaining);
      }
    }
    return;
  }
  if (event.type === "content_block_stop") {
    const active = turn.streamBlocks.get(event.index);
    turn.streamBlocks.delete(event.index);
    if (!active) return;
    if (active.kind === "thinking" && active.itemId !== null) {
      completeReasoning(turn, active.itemId);
    } else if (active.kind === "tool_use" && active.jsonChunks.trim()) {
      try {
        const parsed = asRecord(JSON.parse(active.jsonChunks));
        if (parsed) {
          updateToolCallFromInput(turn, active.callId, active.toolName, parsed);
        }
      } catch {
        // Ignore partial JSON parse errors; the authoritative assistant message will supply full input.
      }
    }
  }
}

// Reconciles authoritative top-level assistant message blocks (text, thinking, and tool_use).
export function handleAssistantMessage(
  turn: Turn,
  message: SDKAssistantMessage,
) {
  if (message.parent_tool_use_id !== null) {
    runtime.subagents.consumeNestedAssistantMessage(turn, message);
    return;
  }
  if (turn.blockDeduper.isDuplicateAssistantUuid(message.uuid)) return;
  if (message.error) {
    turn.lastAssistantError = message.error;
  }
  recordAssistantModel(turn, message.message.model);
  const messageId = message.message.id || turn.messageId || turn.id;
  const hasStreamedUsage =
    turn.streamUsage?.messageId === messageId &&
    extractAssistantContextTokens(turn.streamUsage.usage) !== null;
  if (message.message.model !== "<synthetic>" && !hasStreamedUsage) {
    const usageTokens = extractAssistantContextTokens(
      parseClaudeMessageUsage(message.message.usage),
    );
    if (usageTokens !== null) {
      turn.lastAssistantContextTokens = usageTokens;
      runtime.compaction.reportContextUsage(usageTokens);
    }
  }
  const content = message.message.content;
  if (!Array.isArray(content)) return;

  const { textCount, thinkingCount } = countNonEmptySnapshotBlocks(content);
  let textOrdinal = 0;
  let thinkingOrdinal = 0;
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block || typeof block.type !== "string") continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.length === 0) continue;
      const key = turn.blockDeduper.resolveSnapshotKey(
        messageId,
        "text",
        textOrdinal,
        textCount,
      );
      textOrdinal += 1;
      const suffix = diffBoundedBlockTrack(turn.blocks.get(key), block.text);
      if (suffix) addBlockText(turn, key, suffix);
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string"
    ) {
      if (block.thinking.length === 0) continue;
      const key = turn.blockDeduper.resolveSnapshotKey(
        messageId,
        "thinking",
        thinkingOrdinal,
        thinkingCount,
      );
      thinkingOrdinal += 1;
      const suffix = diffBoundedBlockTrack(
        turn.reasoningBlocks.get(key),
        block.thinking,
      );
      if (suffix) addReasoningText(turn, key, suffix);
      completeReasoning(turn, key);
    } else if (
      block.type === "tool_use" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      const input = asRecord(block.input);
      if (turn.toolCalls.has(block.id)) {
        updateToolCallFromInput(turn, block.id, block.name, input);
      } else {
        ensureToolCallStarted(turn, block.id, block.name, input);
      }
    }
  }
}

// Handles top-level tool progress notifications to keep running tool calls registered.
export function handleToolProgress(
  turn: Turn,
  message: SDKToolProgressMessage,
) {
  if (message.parent_tool_use_id !== null) {
    runtime.subagents.consumeNestedToolProgress(turn, message);
    return;
  }
  const existing = turn.toolCalls.get(message.tool_use_id);
  if (!existing) {
    ensureToolCallStarted(
      turn,
      message.tool_use_id,
      message.tool_name,
      undefined,
    );
    return;
  }
  if (!existing.completed) {
    emit({
      type: "toolCallUpdated",
      turnId: turn.id,
      callId: message.tool_use_id,
      rawToolName: null,
      rawInput: null,
      title: null,
      status: "running",
    });
  }
}

// Applies a single-call tool summary as a title refinement candidate for the Rust classifier.
export function handleToolUseSummary(
  turn: Turn,
  message: SDKToolUseSummaryMessage,
) {
  if (message.preceding_tool_use_ids.length !== 1 || !message.summary.trim()) {
    return;
  }
  const callId = message.preceding_tool_use_ids[0];
  const tracked = turn.toolCalls.get(callId);
  if (!tracked) return;
  const refined = compactTitle(message.summary);
  if (!refined || refined === tracked.summaryTitle) return;
  tracked.summaryTitle = refined;
  emit({
    type: "toolCallUpdated",
    turnId: turn.id,
    callId,
    rawToolName: null,
    rawInput: null,
    title: refined,
    status: null,
  });
}

// Translates top-level user `tool_result` blocks into `toolCallCompleted` events.
export function handleUserMessage(
  turn: Turn,
  message: SDKUserMessage | SDKUserMessageReplay,
) {
  if (message.parent_tool_use_id !== null) {
    runtime.subagents.consumeNestedUserMessage(turn, message);
    return;
  }
  const content = message.message?.content;
  if (!Array.isArray(content)) return;

  const toolResults = content
    .map(asRecord)
    .filter(
      (block): block is Record<string, unknown> =>
        block !== undefined &&
        (block.type === "tool_result" || block.type === "mcp_tool_result"),
    );
  // Message-level `tool_use_result` only describes the single tool call when a user frame carries one result.
  const singleToolUseResult =
    toolResults.length === 1 ? message.tool_use_result : undefined;

  for (const block of toolResults) {
    const callId =
      typeof block.tool_use_id === "string" ? block.tool_use_id : "";
    if (!callId) continue;

    const tracked = ensureToolCallStarted(turn, callId, "Tool", undefined);
    if (tracked.completed) continue;
    tracked.completed = true;

    const isError = block.is_error === true;
    const text = extractToolResultText(block.content);

    emit({
      type: "toolCallCompleted",
      turnId: turn.id,
      callId,
      rawToolName: tracked.toolName,
      isError,
      resultText: text,
      toolUseResult: singleToolUseResult ?? null,
    });
    const summaryText = isError
      ? text || "Tool call failed"
      : text || formatPayload(singleToolUseResult) || "";
    runtime.subagents.completeAgentToolCall(turn, callId, isError, summaryText);
  }
}

// Dispatches structured non-result SDK messages, returning true if the message was handled.
export function consumeStructuredMessage(
  turn: Turn,
  message: SDKMessage,
): boolean {
  switch (message.type) {
    case "stream_event":
      handleStreamEvent(turn, message);
      return true;
    case "assistant":
      handleAssistantMessage(turn, message);
      return true;
    case "user":
      handleUserMessage(turn, message);
      return true;
    case "tool_progress":
      handleToolProgress(turn, message);
      return true;
    case "tool_use_summary":
      handleToolUseSummary(turn, message);
      return true;
    default:
      return false;
  }
}
