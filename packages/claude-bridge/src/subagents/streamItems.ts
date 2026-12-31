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
import { LRUCache } from "lru-cache";
import type { BridgeEvent } from "@/state";
import {
  ClaudeMessageBlockDeduper,
  countNonEmptySnapshotBlocks,
  ensureNonEmptyStreamKey,
} from "@/turn/blockDeduper";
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
import {
  MAX_SUBAGENT_HYDRATED_KEYS,
  MAX_SUBAGENT_PER_AGENT_BLOCKS,
} from "./bounds";
import {
  emitSubagentItemDelta,
  isTerminalSubagentStatus,
  type SubagentItemDeltaPatch,
} from "./protocol";

// Constructs a fresh tracked subagent record with bounded per-agent trace caches.
export function createTrackedSubagentEntry(params: {
  nativeSubagentId: string;
  taskId: string | null;
  parentToolCallId: string | null;
  name: string;
  role: string | null;
  taskTitle: string | null;
  promptPreview: string | null;
  isBackground?: boolean;
  taskType?: string | null;
  isRemote?: boolean;
}): TrackedSubagent {
  return {
    nativeSubagentId: params.nativeSubagentId,
    taskId: params.taskId,
    parentToolCallId: params.parentToolCallId,
    name: params.name,
    role: params.role,
    taskTitle: params.taskTitle,
    promptPreview: params.promptPreview,
    status: "running",
    taskType: params.taskType ?? null,
    isRemote: params.isRemote ?? false,
    isBackground: params.isBackground ?? false,
    seenInBackgroundSnapshot: false,
    canCancel: true,
    hasDetailedStream: false,
    currentStepSummary: null,
    error: null,
    textBlocks: new LRUCache({ max: MAX_SUBAGENT_PER_AGENT_BLOCKS }),
    reasoningBlocks: new LRUCache({ max: MAX_SUBAGENT_PER_AGENT_BLOCKS }),
    toolMeta: new LRUCache({ max: MAX_SUBAGENT_PER_AGENT_BLOCKS }),
    hydratedKeys: new LRUCache<string, true>({
      max: MAX_SUBAGENT_HYDRATED_KEYS,
    }),
    receivedLiveContentStream: false,
    emittedAssistantText: false,
    lastHydratedAt: 0,
    activeHydrations: 0,
    finalResultText: null,
    streamMessageId: undefined,
    streamBlocks: new LRUCache({ max: MAX_SUBAGENT_PER_AGENT_BLOCKS }),
    blockDeduper: new ClaudeMessageBlockDeduper(MAX_SUBAGENT_PER_AGENT_BLOCKS),
  };
}

export interface TrackedSubagent {
  nativeSubagentId: string;
  taskId: string | null;
  parentToolCallId: string | null;
  name: string;
  role: string | null;
  taskTitle: string | null;
  promptPreview: string | null;
  status: SubagentStatus;
  taskType: string | null;
  isRemote: boolean;
  isBackground: boolean;
  seenInBackgroundSnapshot: boolean;
  canCancel: boolean;
  hasDetailedStream: boolean;
  currentStepSummary: string | null;
  error: string | null;
  textBlocks: LRUCache<string, BoundedBlockTrack>;
  reasoningBlocks: LRUCache<string, BoundedBlockTrack>;
  toolMeta: LRUCache<
    string,
    { toolName: string; title?: string; completed?: boolean }
  >;
  hydratedKeys: LRUCache<string, true>;
  receivedLiveContentStream: boolean;
  emittedAssistantText: boolean;
  lastHydratedAt: number;
  activeHydrations: number;
  finalResultText: string | null;
  streamMessageId: string | undefined;
  streamBlocks: LRUCache<
    number,
    {
      kind: "thinking" | "text" | "tool_use";
      itemId: string | null;
      toolName?: string;
    }
  >;
  blockDeduper: ClaudeMessageBlockDeduper;
}

export interface SubagentStreamSink {
  emit: (event: BridgeEvent) => void;
  ensureSubagent(
    turn: Turn,
    primaryId: string,
    parentToolCallId: string | null,
  ): TrackedSubagent;
  emitLifecycle(turn: Turn, entry: TrackedSubagent): void;
  scheduleLiveHydration?(turn: Turn, entry: TrackedSubagent): void;
}

// Extracts a concise human-readable title for nested subagent tool calls from input fields.
export function deriveSubagentToolTitle(
  toolName: string,
  input: Record<string, unknown> | null | undefined,
): string {
  const candidates = [
    input?.file_path,
    input?.filePath,
    input?.path,
    input?.pattern,
    input?.query,
    input?.command,
    input?.cmd,
    input?.url,
    input?.description,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      const value = candidate.trim();
      const short =
        toolName === "Read" || toolName === "Edit" || toolName === "Write"
          ? value.split(/[\\/]/).pop() || value
          : value;
      return compactTitle(`${toolName} ${short}`);
    }
  }
  return compactTitle(toolName);
}

// Returns true when a nested `tool_progress` frame represents an SDK heartbeat rather than a child tool.
function isSyntheticSubagentHeartbeat(
  parentId: string,
  message: SDKToolProgressMessage,
): boolean {
  const toolUseId = message.tool_use_id?.trim() ?? "";
  const toolName = message.tool_name?.trim() ?? "";
  return (
    toolUseId.length === 0 ||
    toolUseId === parentId ||
    toolUseId.includes("-heartbeat-") ||
    toolName === "Agent" ||
    toolName === "Task"
  );
}

// Lazily ensures a nested stream block key exists once non-empty text or thinking content arrives.
function ensureNestedStreamBlockKey(
  subagent: TrackedSubagent,
  index: number,
  kind: "text" | "thinking",
): string {
  return ensureNonEmptyStreamKey({
    deduper: subagent.blockDeduper,
    streamBlocks: subagent.streamBlocks,
    index,
    messageId: subagent.streamMessageId ?? "msg",
    kind,
    createEntry: (itemId) => ({ kind, itemId }),
  });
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
  subagent.receivedLiveContentStream = true;
  const event = message.event;
  if (event.type === "message_start") {
    subagent.streamMessageId = event.message.id || "msg";
    subagent.streamBlocks.clear();
    return;
  }
  if (event.type === "content_block_start") {
    const block = event.content_block;
    if (block.type === "text") {
      if (block.text.length > 0) {
        const key = ensureNestedStreamBlockKey(subagent, event.index, "text");
        emitSubagentTextDelta(sink, turn, subagent, key, block.text);
      } else {
        subagent.streamBlocks.set(event.index, { kind: "text", itemId: null });
      }
    } else if (block.type === "thinking") {
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        const key = ensureNestedStreamBlockKey(
          subagent,
          event.index,
          "thinking",
        );
        emitSubagentReasoningDelta(sink, turn, subagent, key, block.thinking);
      } else {
        subagent.streamBlocks.set(event.index, {
          kind: "thinking",
          itemId: null,
        });
      }
    } else if (block.type === "tool_use") {
      subagent.streamBlocks.set(event.index, {
        kind: "tool_use",
        itemId: block.id,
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
    const delta = event.delta;
    if (delta.type === "text_delta" && delta.text.length > 0) {
      const key = ensureNestedStreamBlockKey(subagent, event.index, "text");
      emitSubagentTextDelta(sink, turn, subagent, key, delta.text);
    } else if (delta.type === "thinking_delta") {
      const thinking = asRecord(delta)?.thinking;
      if (typeof thinking === "string" && thinking.length > 0) {
        const key = ensureNestedStreamBlockKey(
          subagent,
          event.index,
          "thinking",
        );
        emitSubagentReasoningDelta(sink, turn, subagent, key, thinking);
      }
    }
    return;
  }
  if (event.type === "content_block_stop") {
    const active = subagent.streamBlocks.get(event.index);
    subagent.streamBlocks.delete(event.index);
    if (active?.kind === "thinking" && active.itemId !== null) {
      emitSubagentDelta(sink, turn, subagent, {
        itemId: active.itemId,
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
  subagent.receivedLiveContentStream = true;
  if (subagent.blockDeduper.isDuplicateAssistantUuid(message.uuid)) return;
  const content = message.message.content;
  if (!Array.isArray(content)) return;
  const messageId = message.message.id || subagent.streamMessageId || "msg";
  const { textCount, thinkingCount } = countNonEmptySnapshotBlocks(content);
  let textOrdinal = 0;
  let thinkingOrdinal = 0;

  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block || typeof block.type !== "string") continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.length === 0) continue;
      const key = subagent.blockDeduper.resolveSnapshotKey(
        messageId,
        "text",
        textOrdinal,
        textCount,
      );
      textOrdinal += 1;
      const suffix = diffBoundedBlockTrack(
        subagent.textBlocks.get(key),
        block.text,
      );
      if (suffix) emitSubagentTextDelta(sink, turn, subagent, key, suffix);
      emitSubagentDelta(sink, turn, subagent, {
        itemId: key,
        kind: "assistant_text",
        completed: true,
      });
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string"
    ) {
      if (block.thinking.length === 0) continue;
      const key = subagent.blockDeduper.resolveSnapshotKey(
        messageId,
        "thinking",
        thinkingOrdinal,
        thinkingCount,
      );
      thinkingOrdinal += 1;
      const suffix = diffBoundedBlockTrack(
        subagent.reasoningBlocks.get(key),
        block.thinking,
      );
      if (suffix) {
        emitSubagentReasoningDelta(sink, turn, subagent, key, suffix);
      }
      emitSubagentDelta(sink, turn, subagent, {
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
  }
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
  if (isTerminalSubagentStatus(subagent.status)) return;
  if (isSyntheticSubagentHeartbeat(parentId, message)) {
    // Heartbeats indicate active thinking/writing; poll transcript instead of fabricating fake tool rows.
    sink.scheduleLiveHydration?.(turn, subagent);
    return;
  }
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
  const step = meta?.title ?? compactTitle(meta?.toolName ?? message.tool_name);
  if (step && step !== subagent.currentStepSummary) {
    subagent.currentStepSummary = step;
    sink.emitLifecycle(turn, subagent);
  }
  sink.scheduleLiveHydration?.(turn, subagent);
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
  subagent.receivedLiveContentStream = true;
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
    subagent.toolMeta.set(callId, {
      toolName: meta?.toolName ?? "Tool",
      ...(meta?.title ? { title: meta.title } : {}),
      completed: true,
    });
    emitSubagentDelta(sink, turn, subagent, {
      itemId: `tool:${callId}`,
      kind: "tool_call",
      title: meta?.title ?? null,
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
  sink: SubagentStreamSink,
  turn: Turn,
  subagent: TrackedSubagent,
  patch: SubagentItemDeltaPatch,
) {
  subagent.hasDetailedStream = true;
  emitSubagentItemDelta(sink.emit, turn.id, subagent.nativeSubagentId, patch);
}

// Appends and emits one nested subagent assistant text delta under a bounded prefix cap.
function emitSubagentTextDelta(
  sink: SubagentStreamSink,
  turn: Turn,
  subagent: TrackedSubagent,
  itemId: string,
  text: string,
) {
  subagent.emittedAssistantText = true;
  subagent.textBlocks.set(
    itemId,
    appendBoundedBlockTrack(subagent.textBlocks.get(itemId), text),
  );
  emitSubagentDelta(sink, turn, subagent, {
    itemId,
    kind: "assistant_text",
    textDelta: text,
  });
}

// Appends and emits one nested subagent reasoning delta under a bounded prefix cap.
function emitSubagentReasoningDelta(
  sink: SubagentStreamSink,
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
  emitSubagentDelta(sink, turn, subagent, {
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
  const title = deriveSubagentToolTitle(toolName, input);
  subagent.toolMeta.set(callId, { toolName, title });
  emitSubagentDelta(sink, turn, subagent, {
    itemId: `tool:${callId}`,
    kind: "tool_call",
    title,
    rawToolName: toolName,
    rawInput: input ?? null,
    status: "running",
    inputPreview,
  });
  if (title && title !== subagent.currentStepSummary) {
    subagent.currentStepSummary = title;
    sink.emitLifecycle(turn, subagent);
  }
}
