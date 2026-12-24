// Nested subagent trace item projection: translates `parent_tool_use_id !== null` stream events,
// assistant blocks, tool progress updates, and user tool_result blocks into `subagentItemDelta`.
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
  SDKToolProgressMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
} from "@anthropic-ai/claude-agent-sdk";
import type { SubagentStatus, ToolCallStatus } from "@pamu/contracts";
import type { LRUCache } from "lru-cache";
import {
  appendBoundedBlockTrack,
  type BoundedBlockTrack,
  diffBoundedBlockTrack,
  MAX_REASONING_BUFFER_CHARS,
  type Turn,
} from "@/turn/turns";
import {
  asRecord,
  compactTitle,
  extractToolResultText,
  formatPayload,
} from "@/util";
import { emitSubagentItemDelta, type SubagentItemDeltaPatch } from "./protocol";

export interface TrackedSubagent {
  nativeSubagentId: string;
  taskId: string | null;
  parentToolCallId: string | null;
  name: string;
  role: string | null;
  taskTitle: string | null;
  promptPreview: string | null;
  status: SubagentStatus;
  canCancel: boolean;
  hasDetailedStream: boolean;
  currentStepSummary: string | null;
  error: string | null;
  textBlocks: LRUCache<string, BoundedBlockTrack>;
  reasoningBlocks: LRUCache<string, BoundedBlockTrack>;
  toolMeta: LRUCache<string, { toolName: string }>;
  streamMessageId: string | undefined;
  streamBlocks: LRUCache<
    number,
    { kind: "thinking" | "text" | "tool_use"; key: string; toolName?: string }
  >;
}

export interface SubagentStreamSink {
  ensureSubagent(
    turn: Turn,
    primaryId: string,
    parentToolCallId: string | null,
  ): TrackedSubagent;
  emitLifecycle(turn: Turn, entry: TrackedSubagent): void;
}

// Translates nested `stream_event` frames (`parent_tool_use_id !== null`) into subagent trace deltas.
export function projectNestedStreamEvent(
  sink: SubagentStreamSink,
  turn: Turn,
  message: SDKPartialAssistantMessage,
) {
  const parentId = message.parent_tool_use_id;
  if (!parentId) return;
  const subagent = sink.ensureSubagent(turn, parentId, parentId);
  const event = message.event;
  if (event.type === "message_start") {
    subagent.streamMessageId = event.message.id;
    subagent.streamBlocks.clear();
    return;
  }
  if (event.type === "content_block_start") {
    const key = `${subagent.streamMessageId ?? "msg"}:${event.index}`;
    const block = event.content_block;
    if (block.type === "text") {
      subagent.streamBlocks.set(event.index, { kind: "text", key });
      if (block.text) emitSubagentTextDelta(turn, subagent, key, block.text);
    } else if (block.type === "thinking") {
      subagent.streamBlocks.set(event.index, { kind: "thinking", key });
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        emitSubagentReasoningDelta(turn, subagent, key, block.thinking);
      }
    } else if (block.type === "tool_use") {
      subagent.streamBlocks.set(event.index, {
        kind: "tool_use",
        key: block.id,
        toolName: block.name,
      });
      emitSubagentToolStart(
        sink,
        turn,
        subagent,
        block.id,
        block.name,
        asRecord(block.input),
      );
    }
    return;
  }
  if (event.type === "content_block_delta") {
    const key = `${subagent.streamMessageId ?? "msg"}:${event.index}`;
    const delta = event.delta;
    if (delta.type === "text_delta" && delta.text) {
      emitSubagentTextDelta(turn, subagent, key, delta.text);
    } else if (delta.type === "thinking_delta") {
      const thinking = (delta as { thinking?: unknown }).thinking;
      if (typeof thinking === "string" && thinking.length > 0) {
        emitSubagentReasoningDelta(turn, subagent, key, thinking);
      }
    }
    return;
  }
  if (event.type === "content_block_stop") {
    const active = subagent.streamBlocks.get(event.index);
    subagent.streamBlocks.delete(event.index);
    if (active?.kind === "thinking") {
      emitSubagentDelta(turn, subagent, {
        itemId: active.key,
        kind: "reasoning",
        completed: true,
      });
    }
  }
}

// Translates nested `assistant` frames (`parent_tool_use_id !== null`) into subagent trace deltas.
export function projectNestedAssistantMessage(
  sink: SubagentStreamSink,
  turn: Turn,
  message: SDKAssistantMessage,
) {
  const parentId = message.parent_tool_use_id;
  if (!parentId) return;
  const subagent = sink.ensureSubagent(turn, parentId, parentId);
  const content = message.message.content;
  if (!Array.isArray(content)) return;

  content.forEach((rawBlock, index) => {
    const block = asRecord(rawBlock);
    if (!block || typeof block.type !== "string") return;
    const key = `${message.message.id}:${index}`;
    if (block.type === "text" && typeof block.text === "string") {
      const suffix = diffBoundedBlockTrack(
        subagent.textBlocks.get(key),
        block.text,
      );
      if (suffix) emitSubagentTextDelta(turn, subagent, key, suffix);
      emitSubagentDelta(turn, subagent, {
        itemId: key,
        kind: "assistant_text",
        completed: true,
      });
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string"
    ) {
      const suffix = diffBoundedBlockTrack(
        subagent.reasoningBlocks.get(key),
        block.thinking,
      );
      if (suffix) {
        emitSubagentReasoningDelta(turn, subagent, key, suffix);
      }
      emitSubagentDelta(turn, subagent, {
        itemId: key,
        kind: "reasoning",
        completed: true,
      });
    } else if (
      block.type === "tool_use" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      emitSubagentToolStart(
        sink,
        turn,
        subagent,
        block.id,
        block.name,
        asRecord(block.input),
      );
    }
  });
}

// Translates nested `tool_progress` frames into live subagent step summaries and running tool updates.
export function projectNestedToolProgress(
  sink: SubagentStreamSink,
  turn: Turn,
  message: SDKToolProgressMessage,
) {
  const parentId = message.parent_tool_use_id;
  if (!parentId) return;
  const subagent = sink.ensureSubagent(turn, parentId, parentId);
  if (!subagent.toolMeta.has(message.tool_use_id)) {
    emitSubagentToolStart(
      sink,
      turn,
      subagent,
      message.tool_use_id,
      message.tool_name,
      undefined,
    );
  }
  const meta = subagent.toolMeta.get(message.tool_use_id);
  const step = compactTitle(meta?.toolName ?? message.tool_name);
  if (step && step !== subagent.currentStepSummary) {
    subagent.currentStepSummary = step;
    sink.emitLifecycle(turn, subagent);
  }
}

// Translates nested `user` `tool_result` frames into completed subagent tool trace items.
export function projectNestedUserMessage(
  sink: SubagentStreamSink,
  turn: Turn,
  message: SDKUserMessage | SDKUserMessageReplay,
) {
  const parentId = message.parent_tool_use_id;
  if (!parentId) return;
  const subagent = sink.ensureSubagent(turn, parentId, parentId);
  const content = message.message?.content;
  if (!Array.isArray(content)) return;

  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (
      !block ||
      (block.type !== "tool_result" && block.type !== "mcp_tool_result")
    ) {
      continue;
    }
    const callId =
      typeof block.tool_use_id === "string" ? block.tool_use_id : "";
    if (!callId) continue;
    const meta = subagent.toolMeta.get(callId);
    const isError = block.is_error === true;
    const outputText = extractToolResultText(block.content);
    const status: ToolCallStatus = isError ? "failed" : "completed";
    emitSubagentDelta(turn, subagent, {
      itemId: `tool:${callId}`,
      kind: "tool_call",
      title: null,
      rawToolName: meta?.toolName ?? null,
      rawInput: null,
      status,
      outputDelta: !isError && outputText ? outputText : null,
      error: isError ? outputText || "工具调用失败" : null,
      completed: true,
    });
  }
}

// Emits a normalized `subagentItemDelta` event and marks live detailed streaming active.
function emitSubagentDelta(
  turn: Turn,
  subagent: TrackedSubagent,
  patch: SubagentItemDeltaPatch,
) {
  subagent.hasDetailedStream = true;
  emitSubagentItemDelta(turn.id, subagent.nativeSubagentId, patch);
}

// Appends and emits one nested subagent assistant text delta under a bounded prefix cap.
function emitSubagentTextDelta(
  turn: Turn,
  subagent: TrackedSubagent,
  itemId: string,
  text: string,
) {
  subagent.textBlocks.set(
    itemId,
    appendBoundedBlockTrack(subagent.textBlocks.get(itemId), text),
  );
  emitSubagentDelta(turn, subagent, {
    itemId,
    kind: "assistant_text",
    textDelta: text,
  });
}

// Appends and emits one nested subagent reasoning delta under a bounded prefix cap.
function emitSubagentReasoningDelta(
  turn: Turn,
  subagent: TrackedSubagent,
  itemId: string,
  text: string,
) {
  subagent.reasoningBlocks.set(
    itemId,
    appendBoundedBlockTrack(
      subagent.reasoningBlocks.get(itemId),
      text,
      MAX_REASONING_BUFFER_CHARS,
    ),
  );
  emitSubagentDelta(turn, subagent, {
    itemId,
    kind: "reasoning",
    textDelta: text,
  });
}

// Emits a nested subagent tool_call start item and updates the live current step summary.
function emitSubagentToolStart(
  sink: SubagentStreamSink,
  turn: Turn,
  subagent: TrackedSubagent,
  callId: string,
  toolName: string,
  input: Record<string, unknown> | undefined,
) {
  const inputPreview = formatPayload(input);
  subagent.toolMeta.set(callId, { toolName });
  emitSubagentDelta(turn, subagent, {
    itemId: `tool:${callId}`,
    kind: "tool_call",
    title: null,
    rawToolName: toolName,
    rawInput: input ?? null,
    status: "running",
    inputPreview,
  });
  const step = compactTitle(toolName);
  if (step && step !== subagent.currentStepSummary) {
    subagent.currentStepSummary = step;
    sink.emitLifecycle(turn, subagent);
  }
}
