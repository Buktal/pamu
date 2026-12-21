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
import type { ToolCallStatus, ToolKind } from "@pamu/contracts";
import {
  asRecord,
  classifyToolKind,
  compactTitle,
  extractCommand,
  extractToolTitle,
  formatPayload,
} from "./classify";
import {
  type ClaudeMessageUsageLike,
  extractAssistantContextTokens,
} from "./compaction";
import { emit, runtime } from "./state";
import { addBlockText, markStarted, type Turn } from "./turns";

export type StreamBlockState =
  | { kind: "thinking"; itemId: string }
  | { kind: "tool_use"; callId: string; toolName: string; jsonChunks: string };

export type TrackedToolCall = {
  callId: string;
  toolName: string;
  kind: ToolKind;
  title: string;
  command: string | null;
  inputText: string | null;
  planApplied: boolean;
  completed: boolean;
};

/** Upper bound on in-memory streamed reasoning text retained per block for deduplication (matches ADR 0004 32 KiB cap). */
const MAX_REASONING_BUFFER_CHARS = 32 * 1024;
/** Upper bound on in-memory partial JSON input chunks buffered per streamed tool_use block before waiting for the final block. */
const MAX_TOOL_INPUT_BUFFER_CHARS = 64 * 1024;

// Appends reasoning text for an item, emitting `reasoningDelta` only for non-empty increments.
function addReasoningText(turn: Turn, itemId: string, text: string) {
  if (!text) return;
  markStarted(turn);
  const prev = turn.reasoningBlocks.get(itemId);
  let prefix = prev?.prefix ?? "";
  if (prefix.length < MAX_REASONING_BUFFER_CHARS) {
    const remaining = MAX_REASONING_BUFFER_CHARS - prefix.length;
    prefix += text.slice(0, remaining);
  }
  turn.reasoningBlocks.set(itemId, {
    prefix,
    emittedChars: (prev?.emittedChars ?? 0) + text.length,
  });
  emit({ type: "reasoningDelta", turnId: turn.id, itemId, text });
}

// Marks a reasoning item complete and emits `reasoningCompleted` once if any text was streamed.
function completeReasoning(turn: Turn, itemId: string) {
  if (turn.completedReasoning.has(itemId)) return;
  if (!turn.reasoningBlocks.has(itemId)) return;
  turn.completedReasoning.add(itemId);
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

  const kind = classifyToolKind(toolName);
  const title = extractToolTitle(toolName, kind, input);
  const command = extractCommand(kind, input);
  const inputText = formatPayload(input);
  const tracked: TrackedToolCall = {
    callId,
    toolName,
    kind,
    title,
    command,
    inputText,
    planApplied: false,
    completed: false,
  };
  turn.toolCalls.set(callId, tracked);
  markStarted(turn);
  emit({
    type: "toolCallStarted",
    turnId: turn.id,
    callId,
    kind,
    toolName,
    title,
    command,
    input: inputText,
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

  const nextTitle = extractToolTitle(tracked.toolName, tracked.kind, input);
  const nextCommand = extractCommand(tracked.kind, input);
  const nextInput = formatPayload(input);
  const titleChanged = nextTitle !== tracked.title;
  const commandChanged = nextCommand !== tracked.command;
  const inputChanged = nextInput !== tracked.inputText;

  if (titleChanged || commandChanged || inputChanged) {
    tracked.title = nextTitle;
    tracked.command = nextCommand;
    tracked.inputText = nextInput;
    emit({
      type: "toolCallUpdated",
      turnId: turn.id,
      callId,
      kind: null,
      title: titleChanged ? nextTitle : null,
      command: commandChanged ? nextCommand : null,
      input: inputChanged ? nextInput : null,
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

// Translates top-level Anthropic streaming events (text, thinking, and tool_use deltas).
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
    turn.messageId = event.message.id;
    turn.streamBlocks.clear();
    return;
  }
  if (event.type === "content_block_start") {
    const key = `${turn.messageId}:${event.index}`;
    const block = event.content_block;
    if (block.type === "text") {
      addBlockText(turn, key, block.text);
    } else if (block.type === "thinking") {
      turn.streamBlocks.set(event.index, { kind: "thinking", itemId: key });
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        addReasoningText(turn, key, block.thinking);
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
    const key = `${turn.messageId}:${event.index}`;
    const delta = event.delta;
    if (delta.type === "text_delta") {
      addBlockText(turn, key, delta.text);
    } else if (delta.type === "thinking_delta") {
      const thinking = (delta as { thinking?: unknown }).thinking;
      if (typeof thinking === "string" && thinking.length > 0) {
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
    if (active.kind === "thinking") {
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
  if (message.error) {
    turn.lastAssistantError = message.error;
  }
  const usageTokens = extractAssistantContextTokens(
    message.message.usage as ClaudeMessageUsageLike | undefined,
  );
  if (usageTokens !== null) {
    turn.lastAssistantContextTokens = usageTokens;
    runtime.compaction.reportContextUsage(usageTokens);
  }
  const content = message.message.content;
  if (!Array.isArray(content)) return;

  content.forEach((rawBlock, index) => {
    const block = asRecord(rawBlock);
    if (!block || typeof block.type !== "string") return;
    const key = `${message.message.id}:${index}`;
    if (block.type === "text" && typeof block.text === "string") {
      const seen = turn.blocks.get(key) ?? "";
      if (block.text.startsWith(seen)) {
        addBlockText(turn, key, block.text.slice(seen.length));
      }
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string"
    ) {
      const seen = turn.reasoningBlocks.get(key);
      if (seen) {
        if (
          block.thinking.startsWith(seen.prefix) &&
          block.thinking.length > seen.emittedChars
        ) {
          addReasoningText(turn, key, block.thinking.slice(seen.emittedChars));
        }
      } else if (block.thinking.length > 0) {
        addReasoningText(turn, key, block.thinking);
      }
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
  });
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
      kind: null,
      title: null,
      command: null,
      input: null,
      status: "running",
    });
  }
}

// Applies a single-call tool summary as a title refinement when the tool only had its bare name.
export function handleToolUseSummary(
  turn: Turn,
  message: SDKToolUseSummaryMessage,
) {
  if (message.preceding_tool_use_ids.length !== 1 || !message.summary.trim()) {
    return;
  }
  const callId = message.preceding_tool_use_ids[0];
  const tracked = turn.toolCalls.get(callId);
  if (!tracked || tracked.title !== tracked.toolName) return;
  const refined = compactTitle(message.summary);
  if (!refined || refined === tracked.title) return;
  tracked.title = refined;
  emit({
    type: "toolCallUpdated",
    turnId: turn.id,
    callId,
    kind: null,
    title: refined,
    command: null,
    input: null,
    status: null,
  });
}

// Extracts readable text from an Anthropic `tool_result` content field (string or content block array).
function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return formatPayload(content) ?? "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    if (record.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    } else if (typeof record.content === "string") {
      parts.push(record.content);
    } else {
      const formatted = formatPayload(record);
      if (formatted) parts.push(formatted);
    }
  }
  return parts.join("\n").trim();
}

// Extracts numeric exit code and optional stdout/stderr details from Claude's structured tool_use_result.
export function inspectCommandResult(
  resultText: string,
  toolUseResult: unknown,
  isError: boolean,
): { output: string | null; exitCode: number | null; interrupted: boolean } {
  const record = asRecord(toolUseResult);
  let exitCode: number | null = null;
  for (const key of ["exitCode", "exit_code", "returnCode", "return_code"]) {
    const val = record?.[key];
    if (typeof val === "number" && Number.isInteger(val)) {
      if (!(isError && val === 0)) {
        exitCode = val;
        break;
      }
    }
  }
  if (exitCode === null && isError) {
    const match = /(?:^|\b)exit code[:\s]+(-?\d+)/i.exec(resultText);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed)) exitCode = parsed;
    }
  }
  const interrupted = record?.interrupted === true;
  let output = resultText;
  if (record) {
    const stdout = typeof record.stdout === "string" ? record.stdout : "";
    const stderr = typeof record.stderr === "string" ? record.stderr : "";
    if (!output) {
      output = [stdout, stderr].filter(Boolean).join("\n");
    } else if (stderr && !output.includes(stderr)) {
      output = `${output}\n${stderr}`;
    }
  }
  if (exitCode === null && !isError && !interrupted && record) {
    // Only set exit code 0 when structured stdout/stderr confirms shell execution completed cleanly.
    if ("stdout" in record || "stderr" in record) {
      exitCode = 0;
    }
  }
  return {
    output: output.length > 0 ? output : null,
    exitCode,
    interrupted,
  };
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
    let status: ToolCallStatus = isError ? "failed" : "completed";
    let output: string | null = null;
    let result: string | null = null;
    let exitCode: number | null = null;
    let error: string | null = null;

    if (tracked.kind === "command") {
      const inspected = inspectCommandResult(
        text,
        singleToolUseResult,
        isError,
      );
      output = inspected.output;
      exitCode = inspected.exitCode;
      if (inspected.interrupted) {
        status = "interrupted";
      } else if (isError || (exitCode !== null && exitCode !== 0)) {
        status = "failed";
        error = text || `命令退出码 ${exitCode ?? 1}`;
      }
    } else if (isError) {
      error = text || "工具调用失败";
    } else {
      result = text || formatPayload(singleToolUseResult);
    }

    emit({
      type: "toolCallCompleted",
      turnId: turn.id,
      callId,
      status,
      output,
      result,
      exitCode,
      error,
    });
    runtime.subagents.completeAgentToolCall(
      turn,
      callId,
      isError,
      result ?? error ?? text,
    );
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
