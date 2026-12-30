// Native subagent lifecycle tracking for Claude Code SDK messages: maps
// task_started/task_progress/task_notification, interaction origin attribution,
// history hydration, and stopTask cancellation while delegating nested stream projection.
import type {
  getSubagentMessages,
  Query,
  SDKAssistantMessage,
  SDKBackgroundTasksChangedMessage,
  SDKPartialAssistantMessage,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
  SDKToolProgressMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
} from "@anthropic-ai/claude-agent-sdk";
import type { SubagentOrigin, SubagentStatus } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import type { BridgeEvent } from "@/state";
import { ClaudeMessageBlockDeduper } from "@/turn/blockDeduper";
import type { Turn } from "@/turn/turns";
import { asRecord, compactTitle } from "@/util";
import {
  MAX_SUBAGENT_ALIASES,
  MAX_SUBAGENT_HYDRATED_KEYS,
  MAX_SUBAGENT_INTERACTION_ORIGINS,
  MAX_SUBAGENT_PENDING_HYDRATIONS,
  MAX_SUBAGENT_PER_AGENT_BLOCKS,
  MAX_SUBAGENT_TOOL_HINTS,
  MAX_TRACKED_SUBAGENTS,
} from "./bounds";
import { hydrateClaudeSubagentHistory } from "./history";
import { buildPromptPreview, emitSubagentItemDelta } from "./protocol";
import {
  projectNestedAssistantMessage,
  projectNestedStreamEvent,
  projectNestedToolProgress,
  projectNestedUserMessage,
  type SubagentStreamSink,
  type TrackedSubagent,
} from "./streamItems";

type ClaudeTaskSystemMessage =
  | SDKTaskStartedMessage
  | SDKTaskProgressMessage
  | SDKTaskUpdatedMessage
  | SDKTaskNotificationMessage
  | SDKBackgroundTasksChangedMessage;

interface AgentToolHint {
  name: string;
  role: string | null;
  taskTitle: string | null;
  promptPreview: string | null;
  runInBackground: boolean;
}

const BACKGROUND_SUBAGENT_TASK_TYPES = new Set([
  "local_agent",
  "remote_agent",
  "in_process_teammate",
  "local_workflow",
]);

// Returns true when a task type/metadata pair represents a subagent rather than a shell or monitor.
function isBackgroundSubagentTask(
  taskType: string | undefined,
  subagentType: string | undefined,
  hasAgentToolHint = false,
): boolean {
  const normalized = taskType?.trim();
  if (normalized) return BACKGROUND_SUBAGENT_TASK_TYPES.has(normalized);
  return Boolean(subagentType?.trim()) || hasAgentToolHint;
}

// Returns true when a subagent has reached a terminal lifecycle status.
function isTerminalSubagentStatus(status: SubagentStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

// Returns true when a top-level Claude tool invocation spawns or resumes a native subagent.
export function isClaudeSubagentToolName(toolName: string): boolean {
  return toolName === "Agent" || toolName === "Task";
}

const LIVE_HYDRATION_THROTTLE_MS = 2_000;

/** Host dependencies injected into a `ClaudeSubagentTracker` instance. */
export interface SubagentTrackerHost {
  emit: (event: BridgeEvent) => void;
  markStarted: (turn: Turn) => void;
  getSessionId: () => string | undefined;
  getCwd: () => string;
  getSubagentMessagesFn?: typeof getSubagentMessages;
  getActiveHandle?: () => Pick<Query, "stopTask"> | undefined;
}

// Tracks active Claude subagent lifecycles, tool_use_id <-> task_id aliases, and nested stream items.
export class ClaudeSubagentTracker {
  private readonly subagents = new LRUCache<string, TrackedSubagent>({
    max: MAX_TRACKED_SUBAGENTS,
  });
  private readonly aliasToCanonical = new LRUCache<string, string>({
    max: MAX_SUBAGENT_ALIASES,
  });
  private readonly toolHints = new LRUCache<string, AgentToolHint>({
    max: MAX_SUBAGENT_TOOL_HINTS,
  });
  private readonly activeInteractionOrigins = new LRUCache<string, string>({
    max: MAX_SUBAGENT_INTERACTION_ORIGINS,
  });
  private readonly liveBackgroundTasks = new LRUCache<string, true>({
    max: MAX_TRACKED_SUBAGENTS,
  });
  private readonly seenBackgroundTasks = new LRUCache<string, true>({
    max: MAX_TRACKED_SUBAGENTS,
  });
  private readonly pendingHydrations = new Set<Promise<void>>();
  private turnGeneration = 0;
  private readonly host: SubagentTrackerHost;

  // Stream-projection host adapter binding nested frame helpers to this tracker instance.
  private readonly streamSink: SubagentStreamSink;

  constructor(host: SubagentTrackerHost) {
    this.host = host;
    this.streamSink = {
      emit: host.emit,
      ensureSubagent: (turn, primaryId, parentToolCallId) =>
        this.ensureSubagent(turn, primaryId, parentToolCallId),
      emitLifecycle: (turn, entry) => this.emitLifecycle(turn, entry),
      scheduleLiveHydration: (turn, entry) =>
        this.scheduleHydration(turn, entry, false),
    };
  }

  // Awaits bounded in-flight subagent history hydrations for the active turn before emitting `turnFinished`.
  async settlePendingHydrations(timeoutMs = 1500): Promise<void> {
    if (this.pendingHydrations.size === 0) return;
    const tasks = [...this.pendingHydrations];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // Returns true while any non-ambient background subagent is still active in the current turn.
  hasActiveBackgroundSubagents(): boolean {
    for (const taskId of this.liveBackgroundTasks.keys()) {
      const entry = this.resolveByAnyId(taskId);
      if (!entry || !isTerminalSubagentStatus(entry.status)) return true;
    }
    for (const entry of this.subagents.values()) {
      if (entry.isBackground && !isTerminalSubagentStatus(entry.status)) {
        return true;
      }
    }
    return false;
  }

  // Clears per-turn subagent tracking caches once a parent turn settles.
  clearTurn() {
    this.turnGeneration += 1;
    this.subagents.clear();
    this.aliasToCanonical.clear();
    this.toolHints.clear();
    this.activeInteractionOrigins.clear();
    this.liveBackgroundTasks.clear();
    this.seenBackgroundTasks.clear();
    this.pendingHydrations.clear();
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
    const runInBackground = input?.run_in_background === true;
    const hint: AgentToolHint = {
      name,
      role,
      taskTitle,
      promptPreview,
      runInBackground,
    };
    this.toolHints.set(callId, hint);

    const existing = this.resolveByAnyId(callId);
    if (existing) {
      if (existing.name === "Subagent" && name !== "Subagent") {
        existing.name = name;
      }
      existing.role ??= role;
      existing.taskTitle ??= taskTitle;
      existing.promptPreview ??= promptPreview;
      if (runInBackground && !isTerminalSubagentStatus(existing.status)) {
        existing.isBackground = true;
      }
      this.emitLifecycle(turn, existing);
    }
  }

  // Marks an `Agent`/`Task` invocation as running in the background after an `async_launched` tool_result.
  markAgentBackgrounded(
    turn: Turn,
    callId: string,
    agentId?: string,
    description?: string,
  ) {
    const trimmedAgentId = agentId?.trim() || "";
    const entry = this.ensureSubagent(turn, trimmedAgentId || callId, callId);
    if (trimmedAgentId) {
      entry.taskId = trimmedAgentId;
      this.aliasToCanonical.set(trimmedAgentId, entry.nativeSubagentId);
    }
    if (description?.trim()) {
      entry.taskTitle ??= compactTitle(description);
    }
    if (isTerminalSubagentStatus(entry.status)) return;
    entry.isBackground = true;
    entry.status = "running";
    entry.canCancel = true;
    if (entry.taskId) {
      this.liveBackgroundTasks.set(entry.taskId, true);
    }
    this.emitLifecycle(turn, entry);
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
    if (isTerminalSubagentStatus(entry.status)) {
      return;
    }
    // Background subagents return an immediate launch acknowledgement on their parent tool_result.
    if (!isError && entry.isBackground) {
      return;
    }
    const rawSummary = summaryText.trim();
    const compact = rawSummary ? compactTitle(rawSummary) : null;
    entry.status = isError ? "failed" : "completed";
    entry.isBackground = false;
    entry.canCancel = false;
    if (entry.taskId) this.liveBackgroundTasks.delete(entry.taskId);
    this.liveBackgroundTasks.delete(entry.nativeSubagentId);
    if (rawSummary && !isError) {
      entry.finalResultText = rawSummary;
    }
    if (compact) entry.currentStepSummary = compact;
    if (isError) entry.error = rawSummary || "子 Agent 执行失败";
    this.emitLifecycle(turn, entry);
    this.scheduleHydration(turn, entry, true);
  }

  // Consumes Claude SDK task lifecycle and background-task system frames.
  consumeTaskSystemMessage(turn: Turn, message: unknown): boolean {
    const rec = asRecord(message);
    if (rec?.type !== "system") return false;
    const subtype = rec.subtype;
    if (
      subtype !== "task_started" &&
      subtype !== "task_progress" &&
      subtype !== "task_updated" &&
      subtype !== "task_notification" &&
      subtype !== "background_tasks_changed"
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
    if (typed.subtype === "background_tasks_changed") {
      this.onBackgroundTasksChanged(typed);
      return true;
    }
    if (typed.subtype === "task_updated") {
      this.onTaskUpdated(typed);
      return true;
    }
    this.host.markStarted(turn);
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
    projectNestedStreamEvent(this.streamSink, turn, message);
  }

  // Translates nested `assistant` frames (`parent_tool_use_id !== null`) into subagent trace deltas.
  consumeNestedAssistantMessage(turn: Turn, message: SDKAssistantMessage) {
    projectNestedAssistantMessage(this.streamSink, turn, message);
  }

  // Translates nested `tool_progress` frames into live subagent step summaries and running tool updates.
  consumeNestedToolProgress(turn: Turn, message: SDKToolProgressMessage) {
    projectNestedToolProgress(this.streamSink, turn, message);
  }

  // Translates nested `user` `tool_result` frames into completed subagent tool trace items.
  consumeNestedUserMessage(
    turn: Turn,
    message: SDKUserMessage | SDKUserMessageReplay,
  ) {
    projectNestedUserMessage(this.streamSink, turn, message);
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
    const handle = this.host.getActiveHandle?.();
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

    const isBackground = Boolean(
      (msg.is_backgrounded === true || hint?.runInBackground) &&
        isBackgroundSubagentTask(
          msg.task_type,
          msg.subagent_type ?? hint?.role ?? undefined,
          hint !== undefined,
        ),
    );
    if (!entry) {
      entry = this.createEntry(
        taskId,
        taskId,
        toolUseId,
        name,
        role,
        taskTitle,
        promptPreview,
        isBackground,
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
      entry.isBackground ||= isBackground;
      entry.canCancel = true;
      entry.error = null;
    }
    if (entry.isBackground) {
      this.liveBackgroundTasks.set(taskId, true);
    }
    this.aliasToCanonical.set(taskId, entry.nativeSubagentId);
    if (toolUseId) {
      this.aliasToCanonical.set(toolUseId, entry.nativeSubagentId);
    }
    this.emitLifecycle(turn, entry);
  }

  // Handles SDK `task_updated` patches for backgrounding transitions and terminal status changes.
  private onTaskUpdated(msg: SDKTaskUpdatedMessage) {
    const taskId = msg.task_id.trim();
    if (!taskId) return;
    const entry = this.resolveByAnyId(taskId);
    if (msg.patch.is_backgrounded === true && entry) {
      if (!isTerminalSubagentStatus(entry.status)) {
        entry.isBackground = true;
        this.liveBackgroundTasks.set(taskId, true);
      }
    }
    if (
      msg.patch.status === "completed" ||
      msg.patch.status === "failed" ||
      msg.patch.status === "killed"
    ) {
      this.liveBackgroundTasks.delete(taskId);
      if (entry) entry.isBackground = false;
    }
  }

  // Reconciles the live background subagent set from SDK `background_tasks_changed` (REPLACE semantics).
  private onBackgroundTasksChanged(msg: SDKBackgroundTasksChangedMessage) {
    const liveIds = new Set<string>();
    for (const task of msg.tasks ?? []) {
      if (task.ambient === true) continue;
      if (!isBackgroundSubagentTask(task.task_type, task.subagent_type)) {
        continue;
      }
      const taskId = task.task_id?.trim();
      if (!taskId) continue;
      liveIds.add(taskId);
      this.seenBackgroundTasks.set(taskId, true);
      const entry = this.resolveByAnyId(taskId);
      if (entry && !isTerminalSubagentStatus(entry.status)) {
        entry.isBackground = true;
      }
    }
    this.liveBackgroundTasks.clear();
    for (const taskId of liveIds) {
      this.liveBackgroundTasks.set(taskId, true);
    }
    for (const entry of this.subagents.values()) {
      const id = entry.taskId ?? entry.nativeSubagentId;
      if (
        entry.isBackground &&
        this.seenBackgroundTasks.has(id) &&
        !liveIds.has(id)
      ) {
        entry.isBackground = false;
      }
    }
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
    this.scheduleHydration(turn, entry, false);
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
    entry.isBackground = false;
    entry.canCancel = false;
    if (taskId) this.liveBackgroundTasks.delete(taskId);
    this.liveBackgroundTasks.delete(entry.nativeSubagentId);
    if (summary && msg.status === "completed") {
      entry.finalResultText = entry.finalResultText ?? summary;
    }
    if (summary) {
      entry.currentStepSummary = compactTitle(summary);
    }
    this.emitLifecycle(turn, entry);
    this.scheduleHydration(turn, entry, true);
  }

  // Schedules throttled live hydration during active work or unconditional final hydration on settlement.
  private scheduleHydration(
    turn: Turn,
    entry: TrackedSubagent,
    isFinal: boolean,
  ) {
    if (this.pendingHydrations.size >= MAX_SUBAGENT_PENDING_HYDRATIONS) return;
    if (entry.receivedLiveContentStream) return;
    if (!isFinal) {
      if (!entry.taskId || entry.hydrating) return;
      if (Date.now() - entry.lastHydratedAt < LIVE_HYDRATION_THROTTLE_MS) {
        return;
      }
    }
    const agentId = entry.taskId ?? entry.nativeSubagentId;
    if (!agentId.trim()) return;
    const gen = this.turnGeneration;
    entry.hydrating = true;
    entry.lastHydratedAt = Date.now();
    const knownToolIds = new Set<string>(entry.toolMeta.keys());
    const completedToolIds = new Set<string>();
    for (const [toolId, meta] of entry.toolMeta.entries()) {
      if (meta.completed) completedToolIds.add(toolId);
    }
    const task = hydrateClaudeSubagentHistory({
      emit: this.host.emit,
      sessionId: this.host.getSessionId(),
      cwd: this.host.getCwd(),
      getSubagentMessagesFn: this.host.getSubagentMessagesFn,
      turnId: turn.id,
      nativeSubagentId: entry.nativeSubagentId,
      agentId,
      isTurnStillActive: () => this.turnGeneration === gen,
      state: {
        hydratedKeys: entry.hydratedKeys,
        knownToolIds,
        completedToolIds,
        emittedAssistantText: entry.emittedAssistantText,
      },
      settleOpenTools: isFinal,
    })
      .then((result) => {
        if (this.turnGeneration !== gen) return;
        let dirty = false;
        if (result.emittedCount > 0) {
          entry.hasDetailedStream = true;
          dirty = true;
        }
        if (result.emittedAssistantText) {
          entry.emittedAssistantText = true;
        }
        if (result.latestSummary && !isFinal) {
          entry.currentStepSummary = result.latestSummary;
          dirty = true;
        }
        if (
          isFinal &&
          !entry.emittedAssistantText &&
          entry.status === "completed" &&
          entry.finalResultText &&
          !entry.hydratedKeys.has("final-summary")
        ) {
          entry.hydratedKeys.set("final-summary", true);
          emitSubagentItemDelta(
            this.host.emit,
            turn.id,
            entry.nativeSubagentId,
            {
              itemId: "final-summary",
              kind: "assistant_text",
              textDelta: entry.finalResultText,
              completed: true,
            },
          );
          entry.emittedAssistantText = true;
          entry.hasDetailedStream = true;
          entry.currentStepSummary = compactTitle(entry.finalResultText);
          dirty = true;
        }
        if (dirty) {
          this.emitLifecycle(turn, entry);
        }
      })
      .finally(() => {
        entry.hydrating = false;
        this.pendingHydrations.delete(task);
      });
    this.pendingHydrations.add(task);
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
      hint?.runInBackground ?? false,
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
    isBackground = false,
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
      isBackground,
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
      hydrating: false,
      finalResultText: null,
      streamMessageId: undefined,
      streamBlocks: new LRUCache({ max: MAX_SUBAGENT_PER_AGENT_BLOCKS }),
      blockDeduper: new ClaudeMessageBlockDeduper(
        MAX_SUBAGENT_PER_AGENT_BLOCKS,
      ),
    };
  }

  // Emits a `subagentLifecycle` provider event from the current tracked subagent state.
  private emitLifecycle(turn: Turn, entry: TrackedSubagent) {
    this.host.markStarted(turn);
    this.host.emit({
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
}
