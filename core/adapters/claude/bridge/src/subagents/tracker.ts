// Native subagent lifecycle and nested trace stream translation for Claude Code SDK messages:
// maps task_started/task_progress/task_notification, nested parent_tool_use_id frames,
// interaction origin attribution, and stopTask cancellation onto Pamu ProviderEvents.
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  SDKToolProgressMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  SubagentOrigin,
  SubagentStatus,
  ToolCallStatus,
  ToolKind,
} from "@pamu/contracts";
import {
  asRecord,
  classifyToolKind,
  compactTitle,
  extractToolTitle,
  formatPayload,
} from "../classify";
import { emit, runtime } from "../state";
import { markStarted, type Turn } from "../turns";
import { hydrateClaudeSubagentHistory } from "./history";

type ClaudeTaskSystemMessage =
  | SDKTaskStartedMessage
  | SDKTaskProgressMessage
  | SDKTaskNotificationMessage;

interface TrackedSubagent {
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
  textBlocks: Map<string, string>;
  reasoningBlocks: Map<string, string>;
  toolMeta: Map<string, { toolName: string; kind: ToolKind; title: string }>;
  streamMessageId: string | undefined;
  streamBlocks: Map<
    number,
    { kind: "thinking" | "text" | "tool_use"; key: string; toolName?: string }
  >;
}

interface AgentToolHint {
  name: string;
  role: string | null;
  taskTitle: string | null;
  promptPreview: string | null;
}

const MAX_PROMPT_PREVIEW_CHARS = 512;

// Truncates a prompt string into a concise single-paragraph preview.
function buildPromptPreview(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= MAX_PROMPT_PREVIEW_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1)}…`;
}

// Returns true when a top-level Claude tool invocation spawns or resumes a native subagent.
export function isClaudeSubagentToolName(toolName: string): boolean {
  return toolName === "Agent" || toolName === "Task";
}

// Extracts readable string content from a nested Anthropic `tool_result` block payload.
function extractNestedToolResultText(content: unknown): string {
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

// Tracks active Claude subagent lifecycles, tool_use_id <-> task_id aliases, and nested stream items.
export class ClaudeSubagentTracker {
  private readonly subagents = new Map<string, TrackedSubagent>();
  private readonly aliasToCanonical = new Map<string, string>();
  private readonly toolHints = new Map<string, AgentToolHint>();
  private readonly activeInteractionOrigins = new Map<string, string>();

  // Clears per-turn subagent tracking caches once a parent turn settles.
  clearTurn() {
    this.subagents.clear();
    this.aliasToCanonical.clear();
    this.toolHints.clear();
    this.activeInteractionOrigins.clear();
  }

  // Records metadata from a top-level `Agent`/`Task` tool call so nested frames inherit rich labels.
  registerAgentToolCall(
    turn: Turn,
    callId: string,
    toolName: string,
    input: Record<string, unknown> | undefined,
  ) {
    if (!isClaudeSubagentToolName(toolName)) return;
    const rawRole =
      typeof input?.subagent_type === "string"
        ? input.subagent_type.trim()
        : typeof input?.agent_type === "string"
          ? input.agent_type.trim()
          : "";
    const rawDesc =
      typeof input?.description === "string" ? input.description.trim() : "";
    const rawName = typeof input?.name === "string" ? input.name.trim() : "";
    const promptPreview = buildPromptPreview(input?.prompt);
    const role = rawRole || null;
    const name = rawName || role || "Subagent";
    const taskTitle = rawDesc
      ? compactTitle(rawDesc)
      : promptPreview
        ? compactTitle(promptPreview)
        : null;
    const hint: AgentToolHint = { name, role, taskTitle, promptPreview };
    this.toolHints.set(callId, hint);

    const existing = this.resolveByAnyId(callId);
    if (existing) {
      if (existing.name === "Subagent" && name !== "Subagent") {
        existing.name = name;
      }
      existing.role ??= role;
      existing.taskTitle ??= taskTitle;
      existing.promptPreview ??= promptPreview;
      this.emitLifecycle(turn, existing);
    }
  }

  // Finalizes a subagent when its parent `Agent`/`Task` tool_result arrives without a prior task_notification.
  completeAgentToolCall(
    turn: Turn,
    callId: string,
    isError: boolean,
    summaryText: string,
  ) {
    const entry = this.resolveByAnyId(callId);
    if (!entry) return;
    if (
      entry.status === "completed" ||
      entry.status === "failed" ||
      entry.status === "cancelled" ||
      entry.status === "interrupted"
    ) {
      return;
    }
    const compact = summaryText.trim() ? compactTitle(summaryText) : null;
    entry.status = isError ? "failed" : "completed";
    entry.canCancel = false;
    if (compact) entry.currentStepSummary = compact;
    if (isError) entry.error = summaryText.trim() || "子 Agent 执行失败";
    this.emitLifecycle(turn, entry);
  }

  // Consumes Claude SDK `task_started`, `task_progress`, and `task_notification` system frames.
  consumeTaskSystemMessage(turn: Turn, message: unknown): boolean {
    const rec = asRecord(message);
    if (rec?.type !== "system") return false;
    const subtype = rec.subtype;
    if (
      subtype !== "task_started" &&
      subtype !== "task_progress" &&
      subtype !== "task_notification"
    ) {
      return false;
    }
    const typed = message as ClaudeTaskSystemMessage;
    if (
      ("ambient" in typed && typed.ambient === true) ||
      ("skip_transcript" in typed && typed.skip_transcript === true)
    ) {
      return true;
    }
    markStarted(turn);
    if (typed.subtype === "task_started") {
      this.onTaskStarted(turn, typed);
    } else if (typed.subtype === "task_progress") {
      this.onTaskProgress(turn, typed);
    } else {
      this.onTaskNotification(turn, typed);
    }
    return true;
  }

  // Translates nested `stream_event` frames (`parent_tool_use_id !== null`) into subagent trace deltas.
  consumeNestedStreamEvent(turn: Turn, message: SDKPartialAssistantMessage) {
    const parentId = message.parent_tool_use_id;
    if (!parentId) return;
    const subagent = this.ensureSubagent(turn, parentId, parentId);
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
        if (block.text)
          this.emitSubagentTextDelta(turn, subagent, key, block.text);
      } else if (block.type === "thinking") {
        subagent.streamBlocks.set(event.index, { kind: "thinking", key });
        if (typeof block.thinking === "string" && block.thinking.length > 0) {
          this.emitSubagentReasoningDelta(turn, subagent, key, block.thinking);
        }
      } else if (block.type === "tool_use") {
        subagent.streamBlocks.set(event.index, {
          kind: "tool_use",
          key: block.id,
          toolName: block.name,
        });
        this.emitSubagentToolStart(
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
        this.emitSubagentTextDelta(turn, subagent, key, delta.text);
      } else if (delta.type === "thinking_delta") {
        const thinking = (delta as { thinking?: unknown }).thinking;
        if (typeof thinking === "string" && thinking.length > 0) {
          this.emitSubagentReasoningDelta(turn, subagent, key, thinking);
        }
      }
      return;
    }
    if (event.type === "content_block_stop") {
      const active = subagent.streamBlocks.get(event.index);
      subagent.streamBlocks.delete(event.index);
      if (active?.kind === "thinking") {
        this.emitSubagentDelta(turn, subagent, {
          itemId: active.key,
          kind: "reasoning",
          completed: true,
        });
      }
    }
  }

  // Translates nested `assistant` frames (`parent_tool_use_id !== null`) into subagent trace deltas.
  consumeNestedAssistantMessage(turn: Turn, message: SDKAssistantMessage) {
    const parentId = message.parent_tool_use_id;
    if (!parentId) return;
    const subagent = this.ensureSubagent(turn, parentId, parentId);
    const content = message.message.content;
    if (!Array.isArray(content)) return;

    content.forEach((rawBlock, index) => {
      const block = asRecord(rawBlock);
      if (!block || typeof block.type !== "string") return;
      const key = `${message.message.id}:${index}`;
      if (block.type === "text" && typeof block.text === "string") {
        const seen = subagent.textBlocks.get(key) ?? "";
        if (block.text.startsWith(seen)) {
          const suffix = block.text.slice(seen.length);
          if (suffix) this.emitSubagentTextDelta(turn, subagent, key, suffix);
        } else if (!seen && block.text) {
          this.emitSubagentTextDelta(turn, subagent, key, block.text);
        }
        this.emitSubagentDelta(turn, subagent, {
          itemId: key,
          kind: "assistant_text",
          completed: true,
        });
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        const seen = subagent.reasoningBlocks.get(key) ?? "";
        if (block.thinking.startsWith(seen)) {
          const suffix = block.thinking.slice(seen.length);
          if (suffix) {
            this.emitSubagentReasoningDelta(turn, subagent, key, suffix);
          }
        } else if (!seen && block.thinking) {
          this.emitSubagentReasoningDelta(turn, subagent, key, block.thinking);
        }
        this.emitSubagentDelta(turn, subagent, {
          itemId: key,
          kind: "reasoning",
          completed: true,
        });
      } else if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      ) {
        this.emitSubagentToolStart(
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
  consumeNestedToolProgress(turn: Turn, message: SDKToolProgressMessage) {
    const parentId = message.parent_tool_use_id;
    if (!parentId) return;
    const subagent = this.ensureSubagent(turn, parentId, parentId);
    if (!subagent.toolMeta.has(message.tool_use_id)) {
      this.emitSubagentToolStart(
        turn,
        subagent,
        message.tool_use_id,
        message.tool_name,
        undefined,
      );
    }
    const meta = subagent.toolMeta.get(message.tool_use_id);
    const step = compactTitle(meta?.title ?? message.tool_name);
    if (step && step !== subagent.currentStepSummary) {
      subagent.currentStepSummary = step;
      this.emitLifecycle(turn, subagent);
    }
  }

  // Translates nested `user` `tool_result` frames into completed subagent tool trace items.
  consumeNestedUserMessage(
    turn: Turn,
    message: SDKUserMessage | SDKUserMessageReplay,
  ) {
    const parentId = message.parent_tool_use_id;
    if (!parentId) return;
    const subagent = this.ensureSubagent(turn, parentId, parentId);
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
      const outputText = extractNestedToolResultText(block.content);
      const status: ToolCallStatus = isError ? "failed" : "completed";
      emit({
        type: "subagentItemDelta",
        turnId: turn.id,
        delta: {
          nativeSubagentId: subagent.nativeSubagentId,
          itemId: `tool:${callId}`,
          kind: "tool_call",
          title: meta?.title ?? null,
          toolName: meta?.toolName ?? null,
          toolKind: meta?.kind ?? null,
          status,
          textDelta: null,
          inputPreview: null,
          outputDelta: !isError && outputText ? outputText : null,
          error: isError ? outputText || "工具调用失败" : null,
          completed: true,
        },
      });
    }
  }

  // Resolves a subagent origin for `canUseTool` and transitions the subagent to `waiting` while blocked.
  beginInteraction(
    turn: Turn,
    requestId: string,
    agentId: string | undefined,
  ): SubagentOrigin | null {
    const trimmed = agentId?.trim();
    if (!trimmed) return null;
    const subagent = this.ensureSubagent(turn, trimmed, null);
    this.activeInteractionOrigins.set(requestId, subagent.nativeSubagentId);
    if (subagent.status !== "waiting") {
      subagent.status = "waiting";
      this.emitLifecycle(turn, subagent);
    }
    return {
      subagentId: subagent.nativeSubagentId,
      name: subagent.name,
      role: subagent.role,
    };
  }

  // Restores a waiting subagent back to `running` once its bubbled interaction resolves.
  endInteraction(turn: Turn, requestId: string) {
    const canonical = this.activeInteractionOrigins.get(requestId);
    if (!canonical) return;
    this.activeInteractionOrigins.delete(requestId);
    const subagent = this.subagents.get(canonical);
    if (subagent && subagent.status === "waiting") {
      subagent.status = "running";
      this.emitLifecycle(turn, subagent);
    }
  }

  // Invokes Claude SDK `stopTask` for a running native subagent when supported by the active query.
  async cancelSubagent(nativeSubagentId: string) {
    const entry = this.resolveByAnyId(nativeSubagentId);
    const targetTaskId = entry?.taskId ?? nativeSubagentId;
    const handle = runtime.current?.handle;
    if (!handle || typeof handle.stopTask !== "function") return;
    await handle.stopTask(targetTaskId);
  }

  // Handles SDK `task_started` by registering/updating the subagent and mapping `tool_use_id` -> `task_id`.
  private onTaskStarted(turn: Turn, msg: SDKTaskStartedMessage) {
    const toolUseId = msg.tool_use_id?.trim() || null;
    const taskId = msg.task_id.trim();
    if (!taskId) return;
    const hint = toolUseId ? this.toolHints.get(toolUseId) : undefined;

    // Reuse an entry already created under `tool_use_id` if nested events arrived ahead of `task_started`.
    let entry =
      (toolUseId ? this.resolveByAnyId(toolUseId) : undefined) ??
      this.resolveByAnyId(taskId);
    const role =
      msg.subagent_type?.trim() || hint?.role || msg.task_type?.trim() || null;
    const name = hint?.name || role || "Subagent";
    const taskTitle =
      (msg.description?.trim() ? compactTitle(msg.description) : null) ??
      hint?.taskTitle ??
      null;
    const promptPreview =
      buildPromptPreview(msg.prompt) ?? hint?.promptPreview ?? null;

    if (!entry) {
      entry = this.createEntry(
        taskId,
        taskId,
        toolUseId,
        name,
        role,
        taskTitle,
        promptPreview,
      );
      this.subagents.set(entry.nativeSubagentId, entry);
    } else {
      entry.taskId = taskId;
      if (toolUseId) entry.parentToolCallId ??= toolUseId;
      if (entry.name === "Subagent" && name !== "Subagent") entry.name = name;
      entry.role ??= role;
      entry.taskTitle = taskTitle ?? entry.taskTitle;
      entry.promptPreview = promptPreview ?? entry.promptPreview;
      entry.status = "running";
      entry.canCancel = true;
      entry.error = null;
    }
    this.aliasToCanonical.set(taskId, entry.nativeSubagentId);
    if (toolUseId) {
      this.aliasToCanonical.set(toolUseId, entry.nativeSubagentId);
    }
    this.emitLifecycle(turn, entry);
  }

  // Handles SDK `task_progress` by updating the live single-line current step summary.
  private onTaskProgress(turn: Turn, msg: SDKTaskProgressMessage) {
    const toolUseId = msg.tool_use_id?.trim() || null;
    const taskId = msg.task_id.trim();
    const entry = this.ensureSubagent(
      turn,
      taskId || toolUseId || "",
      toolUseId,
    );
    if (taskId) {
      entry.taskId = taskId;
      this.aliasToCanonical.set(taskId, entry.nativeSubagentId);
    }
    if (toolUseId) {
      entry.parentToolCallId ??= toolUseId;
      this.aliasToCanonical.set(toolUseId, entry.nativeSubagentId);
    }
    if (msg.subagent_type?.trim() && !entry.role) {
      entry.role = msg.subagent_type.trim();
    }
    const nextStep =
      (msg.summary?.trim() ? compactTitle(msg.summary) : null) ??
      (msg.last_tool_name?.trim() ? compactTitle(msg.last_tool_name) : null) ??
      (msg.description?.trim() ? compactTitle(msg.description) : null);
    if (nextStep) entry.currentStepSummary = nextStep;
    if (entry.status === "pending" || entry.status === "idle") {
      entry.status = "running";
    }
    entry.canCancel = true;
    this.emitLifecycle(turn, entry);
  }

  // Handles SDK `task_notification` by settling the subagent into `completed`, `failed`, or `cancelled`.
  private onTaskNotification(turn: Turn, msg: SDKTaskNotificationMessage) {
    const toolUseId = msg.tool_use_id?.trim() || null;
    const taskId = msg.task_id.trim();
    const entry = this.ensureSubagent(
      turn,
      taskId || toolUseId || "",
      toolUseId,
    );
    if (taskId) {
      entry.taskId = taskId;
      this.aliasToCanonical.set(taskId, entry.nativeSubagentId);
    }
    if (toolUseId) {
      entry.parentToolCallId ??= toolUseId;
      this.aliasToCanonical.set(toolUseId, entry.nativeSubagentId);
    }
    const summary = msg.summary?.trim() || "";
    if (msg.status === "completed") {
      entry.status = "completed";
      entry.error = null;
    } else if (msg.status === "failed") {
      entry.status = "failed";
      entry.error = summary || "子 Agent 执行失败";
    } else {
      entry.status =
        msg.reason === "worker_restart" ? "interrupted" : "cancelled";
      entry.error = null;
    }
    entry.canCancel = false;
    if (summary) {
      entry.currentStepSummary = compactTitle(summary);
    }
    this.emitLifecycle(turn, entry);
    // When no live nested stream arrived for this subagent, hydrate bounded history via `getSubagentMessages`.
    if (!entry.hasDetailedStream) {
      const agentId = entry.taskId ?? entry.nativeSubagentId;
      void hydrateClaudeSubagentHistory(
        turn.id,
        entry.nativeSubagentId,
        agentId,
      ).then((hydrated) => {
        if (hydrated) {
          entry.hasDetailedStream = true;
          this.emitLifecycle(turn, entry);
        }
      });
    }
  }

  // Resolves an existing subagent by either canonical ID, task_id, or parent tool_use_id.
  private resolveByAnyId(id: string): TrackedSubagent | undefined {
    const canonical = this.aliasToCanonical.get(id) ?? id;
    return this.subagents.get(canonical);
  }

  // Ensures a subagent entry exists for `primaryId`, inheriting any cached top-level Agent tool hint.
  private ensureSubagent(
    turn: Turn,
    primaryId: string,
    parentToolCallId: string | null,
  ): TrackedSubagent {
    const existing =
      this.resolveByAnyId(primaryId) ??
      (parentToolCallId ? this.resolveByAnyId(parentToolCallId) : undefined);
    if (existing) {
      if (parentToolCallId) {
        existing.parentToolCallId ??= parentToolCallId;
        this.aliasToCanonical.set(parentToolCallId, existing.nativeSubagentId);
      }
      this.aliasToCanonical.set(primaryId, existing.nativeSubagentId);
      return existing;
    }
    const hint = parentToolCallId
      ? this.toolHints.get(parentToolCallId)
      : this.toolHints.get(primaryId);
    const entry = this.createEntry(
      primaryId,
      null,
      parentToolCallId,
      hint?.name ?? "Subagent",
      hint?.role ?? null,
      hint?.taskTitle ?? null,
      hint?.promptPreview ?? null,
    );
    this.subagents.set(entry.nativeSubagentId, entry);
    this.aliasToCanonical.set(primaryId, entry.nativeSubagentId);
    if (parentToolCallId) {
      this.aliasToCanonical.set(parentToolCallId, entry.nativeSubagentId);
    }
    this.emitLifecycle(turn, entry);
    return entry;
  }

  // Constructs a fresh tracked subagent record.
  private createEntry(
    nativeSubagentId: string,
    taskId: string | null,
    parentToolCallId: string | null,
    name: string,
    role: string | null,
    taskTitle: string | null,
    promptPreview: string | null,
  ): TrackedSubagent {
    return {
      nativeSubagentId,
      taskId,
      parentToolCallId,
      name,
      role,
      taskTitle,
      promptPreview,
      status: "running",
      canCancel: true,
      hasDetailedStream: true,
      currentStepSummary: null,
      error: null,
      textBlocks: new Map(),
      reasoningBlocks: new Map(),
      toolMeta: new Map(),
      streamMessageId: undefined,
      streamBlocks: new Map(),
    };
  }

  // Emits a `subagentLifecycle` provider event from the current tracked subagent state.
  private emitLifecycle(turn: Turn, entry: TrackedSubagent) {
    markStarted(turn);
    emit({
      type: "subagentLifecycle",
      turnId: turn.id,
      update: {
        nativeSubagentId: entry.nativeSubagentId,
        parentToolCallId: entry.parentToolCallId,
        name: entry.name,
        role: entry.role,
        taskTitle: entry.taskTitle,
        promptPreview: entry.promptPreview,
        status: entry.status,
        canCancel: entry.canCancel,
        hasDetailedStream: entry.hasDetailedStream,
        currentStepSummary: entry.currentStepSummary,
        error: entry.error,
      },
    });
  }

  // Appends and emits one nested subagent assistant text delta.
  private emitSubagentTextDelta(
    turn: Turn,
    subagent: TrackedSubagent,
    itemId: string,
    text: string,
  ) {
    subagent.textBlocks.set(
      itemId,
      (subagent.textBlocks.get(itemId) ?? "") + text,
    );
    this.emitSubagentDelta(turn, subagent, {
      itemId,
      kind: "assistant_text",
      textDelta: text,
    });
  }

  // Emits a normalized `subagentItemDelta` event with null defaults for omitted fields.
  private emitSubagentDelta(
    turn: Turn,
    subagent: TrackedSubagent,
    patch: {
      itemId: string;
      kind:
        | "assistant_text"
        | "reasoning"
        | "tool_call"
        | "plan_update"
        | "failure";
      title?: string | null;
      toolName?: string | null;
      toolKind?: ToolKind | null;
      status?: "running" | "completed" | "failed" | null;
      textDelta?: string | null;
      inputPreview?: string | null;
      outputDelta?: string | null;
      error?: string | null;
      completed?: boolean;
    },
  ) {
    emit({
      type: "subagentItemDelta",
      turnId: turn.id,
      delta: {
        nativeSubagentId: subagent.nativeSubagentId,
        itemId: patch.itemId,
        kind: patch.kind,
        title: patch.title ?? null,
        toolName: patch.toolName ?? null,
        toolKind: patch.toolKind ?? null,
        status: patch.status ?? null,
        textDelta: patch.textDelta ?? null,
        inputPreview: patch.inputPreview ?? null,
        outputDelta: patch.outputDelta ?? null,
        error: patch.error ?? null,
        completed: patch.completed ?? false,
      },
    });
  }

  // Appends and emits one nested subagent reasoning delta.
  private emitSubagentReasoningDelta(
    turn: Turn,
    subagent: TrackedSubagent,
    itemId: string,
    text: string,
  ) {
    subagent.reasoningBlocks.set(
      itemId,
      (subagent.reasoningBlocks.get(itemId) ?? "") + text,
    );
    this.emitSubagentDelta(turn, subagent, {
      itemId,
      kind: "reasoning",
      textDelta: text,
    });
  }

  // Emits a nested subagent tool_call start item and updates the live current step summary.
  private emitSubagentToolStart(
    turn: Turn,
    subagent: TrackedSubagent,
    callId: string,
    toolName: string,
    input: Record<string, unknown> | undefined,
  ) {
    const kind = classifyToolKind(toolName);
    const title = extractToolTitle(toolName, kind, input);
    const inputPreview = formatPayload(input);
    subagent.toolMeta.set(callId, { toolName, kind, title });
    this.emitSubagentDelta(turn, subagent, {
      itemId: `tool:${callId}`,
      kind: "tool_call",
      title,
      toolName,
      toolKind: kind,
      status: "running",
      inputPreview,
    });
    const step = compactTitle(title || toolName);
    if (step && step !== subagent.currentStepSummary) {
      subagent.currentStepSummary = step;
      this.emitLifecycle(turn, subagent);
    }
  }
}
