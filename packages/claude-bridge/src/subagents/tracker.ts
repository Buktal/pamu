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
import type { SubagentOrigin } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import type { BridgeEvent } from "@/state";
import type { Turn } from "@/turn/turns";
import { asRecord, compactTitle } from "@/util";
import {
  MAX_SUBAGENT_ALIASES,
  MAX_SUBAGENT_INTERACTION_ORIGINS,
  MAX_SUBAGENT_PENDING_HYDRATIONS,
  MAX_SUBAGENT_TOOL_HINTS,
  MAX_TRACKED_SUBAGENTS,
} from "./bounds";
import { runTrackedSubagentHydration } from "./history";
import {
  backfillTerminalSubagentFields,
  buildPromptPreview,
  emitSubagentFinalSummaryFallback,
  emitSubagentLifecycle,
  extractIgnoredTaskId,
  isBackgroundSubagentTask,
  isClaudeSubagentToolName,
  isTaskSystemSubtype,
  isTerminalSubagentStatus,
  reconcileBackgroundTasksSnapshot,
  resolveTaskNotificationOutcome,
} from "./protocol";
import {
  createTrackedSubagentEntry,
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
    dispose: (value, _key, reason) => {
      if (reason !== "evict") return;
      this.liveBackgroundTasks.delete(value.nativeSubagentId);
      if (value.taskId) {
        this.liveBackgroundTasks.delete(value.taskId);
        if (
          this.aliasToCanonical.get(value.taskId) === value.nativeSubagentId
        ) {
          this.aliasToCanonical.delete(value.taskId);
        }
      }
      if (
        value.parentToolCallId &&
        this.aliasToCanonical.get(value.parentToolCallId) ===
          value.nativeSubagentId
      ) {
        this.aliasToCanonical.delete(value.parentToolCallId);
      }
    },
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
  private readonly ignoredNonSubagentTasks = new LRUCache<string, true>({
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
    this.ignoredNonSubagentTasks.clear();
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

  // Marks an `Agent`/`Task` invocation as running in the background after an `async_launched`/`remote_launched` tool_result.
  markAgentBackgrounded(
    turn: Turn,
    callId: string,
    agentId?: string,
    description?: string,
    isRemote = false,
  ) {
    const trimmedAgentId = agentId?.trim() || "";
    const entry = this.ensureSubagent(turn, trimmedAgentId || callId, callId);
    if (trimmedAgentId) {
      entry.taskId = trimmedAgentId;
      this.setAlias(trimmedAgentId, entry.nativeSubagentId);
    }
    if (description?.trim()) {
      entry.taskTitle ??= compactTitle(description);
    }
    if (isTerminalSubagentStatus(entry.status)) return;
    entry.isBackground = true;
    if (entry.status === "pending" || entry.status === "idle") {
      entry.status = "running";
    }
    entry.canCancel = true;
    if (isRemote || entry.taskType === "remote_agent") {
      entry.isRemote = true;
      entry.taskType ??= "remote_agent";
    }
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
    if (!entry || isTerminalSubagentStatus(entry.status)) return;
    // Background subagents return an immediate launch acknowledgement on their parent tool_result.
    if (!isError && entry.isBackground) return;
    const rawSummary = summaryText.trim();
    const compact = rawSummary ? compactTitle(rawSummary) : null;
    this.settleSubagent(turn, entry, isError ? "failed" : "completed", {
      error: isError ? rawSummary || "子 Agent 执行失败" : null,
      finalResultText: rawSummary && !isError ? rawSummary : null,
      currentStepSummary: compact,
    });
  }

  // Transitions one subagent to a terminal state, clears live-background tracking, and triggers final hydration.
  private settleSubagent(
    turn: Turn,
    entry: TrackedSubagent,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    opts: {
      error: string | null;
      finalResultText?: string | null;
      currentStepSummary?: string | null;
    },
  ): void {
    if (entry.taskId) this.liveBackgroundTasks.delete(entry.taskId);
    this.liveBackgroundTasks.delete(entry.nativeSubagentId);
    entry.isBackground = false;
    entry.canCancel = false;
    entry.isRemote = false;
    if (isTerminalSubagentStatus(entry.status)) return;
    entry.status = status;
    entry.error = opts.error;
    if (opts.finalResultText) {
      entry.finalResultText = entry.finalResultText ?? opts.finalResultText;
    }
    if (opts.currentStepSummary) {
      entry.currentStepSummary = opts.currentStepSummary;
    }
    this.emitLifecycle(turn, entry);
    if (entry.taskType === null || this.isTrackableSubagent(entry)) {
      this.scheduleHydration(turn, entry, true);
    }
  }

  // Returns whether `entry` represents a trackable subagent (excluding shell/ambient tasks like `local_bash`).
  private isTrackableSubagent(entry: TrackedSubagent): boolean {
    return isBackgroundSubagentTask(
      entry.taskType ?? undefined,
      entry.role ?? undefined,
      entry.parentToolCallId !== null &&
        this.toolHints.has(entry.parentToolCallId),
    );
  }

  // Returns true for non-subagent tasks (such as `local_bash`) that must not consume subagent LRU slots or emit lifecycle events.
  private isIgnoredNonSubagentTask(
    taskId: string,
    toolUseId: string | null,
    taskType?: string | null,
    subagentType?: string | null,
  ): boolean {
    if (taskId && this.ignoredNonSubagentTasks.has(taskId)) return true;
    const existing =
      (toolUseId ? this.resolveByAnyId(toolUseId) : undefined) ??
      (taskId ? this.resolveByAnyId(taskId) : undefined);
    if (existing) return false;
    if (toolUseId && this.toolHints.has(toolUseId)) return false;
    const trimmedType = taskType?.trim();
    if (
      trimmedType &&
      !isBackgroundSubagentTask(trimmedType, subagentType ?? undefined, false)
    ) {
      if (taskId) this.ignoredNonSubagentTasks.set(taskId, true);
      return true;
    }
    return false;
  }

  // Consumes Claude SDK task lifecycle and background-task system frames.
  consumeTaskSystemMessage(
    turn: Turn,
    message: unknown,
    hasDeferredResult = false,
  ): boolean {
    const rec = asRecord(message);
    if (rec?.type !== "system" || !isTaskSystemSubtype(rec.subtype)) {
      return false;
    }
    const typed = message as ClaudeTaskSystemMessage;
    const ignoredTaskId = extractIgnoredTaskId(typed);
    if (ignoredTaskId !== null) {
      if (ignoredTaskId && !this.resolveByAnyId(ignoredTaskId)) {
        this.ignoredNonSubagentTasks.set(ignoredTaskId, true);
      }
      return true;
    }
    if (typed.subtype === "background_tasks_changed") {
      this.onBackgroundTasksChanged(typed, hasDeferredResult);
      return true;
    }
    if (typed.subtype === "task_updated") {
      this.onTaskUpdated(turn, typed);
      return true;
    }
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
    if (
      this.isIgnoredNonSubagentTask(
        taskId,
        toolUseId,
        msg.task_type,
        msg.subagent_type,
      )
    ) {
      return;
    }
    this.host.markStarted(turn);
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
      entry = createTrackedSubagentEntry({
        nativeSubagentId: taskId,
        taskId,
        parentToolCallId: toolUseId,
        name,
        role,
        taskTitle,
        promptPreview,
        isBackground,
        taskType: msg.task_type?.trim() || null,
      });
      this.subagents.set(entry.nativeSubagentId, entry);
    } else {
      entry.taskId = taskId;
      if (toolUseId) entry.parentToolCallId ??= toolUseId;
      if (entry.name === "Subagent" && name !== "Subagent") entry.name = name;
      entry.role ??= role;
      entry.taskTitle = taskTitle ?? entry.taskTitle;
      entry.promptPreview = promptPreview ?? entry.promptPreview;
      entry.taskType ??= msg.task_type?.trim() || null;
      this.setAlias(taskId, entry.nativeSubagentId);
      this.setAlias(toolUseId, entry.nativeSubagentId);
      if (isTerminalSubagentStatus(entry.status)) return;
      if (entry.status === "pending" || entry.status === "idle") {
        entry.status = "running";
        entry.error = null;
      }
      entry.isBackground ||= isBackground;
      entry.canCancel = true;
    }
    if (entry.isBackground) {
      this.liveBackgroundTasks.set(taskId, true);
      if (msg.task_type === "remote_agent") {
        entry.isRemote = true;
      }
    }
    this.setAlias(taskId, entry.nativeSubagentId);
    this.setAlias(toolUseId, entry.nativeSubagentId);
    this.emitLifecycle(turn, entry);
  }

  // Handles SDK `task_updated` patches for backgrounding transitions and terminal status changes.
  private onTaskUpdated(turn: Turn, msg: SDKTaskUpdatedMessage) {
    const taskId = msg.task_id.trim();
    if (!taskId) return;
    if (this.ignoredNonSubagentTasks.has(taskId)) return;
    const entry = this.resolveByAnyId(taskId);
    if (msg.patch.is_backgrounded === true && entry) {
      if (
        (entry.taskType === null || this.isTrackableSubagent(entry)) &&
        !isTerminalSubagentStatus(entry.status)
      ) {
        entry.isBackground = true;
        this.liveBackgroundTasks.set(taskId, true);
        if (entry.taskType === "remote_agent") {
          entry.isRemote = true;
        }
      }
    }
    if (
      msg.patch.status === "completed" ||
      msg.patch.status === "failed" ||
      msg.patch.status === "killed"
    ) {
      this.liveBackgroundTasks.delete(taskId);
      if (entry) {
        this.settleSubagent(
          turn,
          entry,
          msg.patch.status === "completed"
            ? "completed"
            : msg.patch.status === "failed"
              ? "failed"
              : "cancelled",
          {
            error:
              msg.patch.status === "failed"
                ? msg.patch.error?.trim() || entry.error || "子 Agent 执行失败"
                : null,
          },
        );
      }
    }
  }

  // Reconciles the live background subagent set from SDK `background_tasks_changed` (REPLACE semantics).
  private onBackgroundTasksChanged(
    msg: SDKBackgroundTasksChangedMessage,
    hasDeferredResult = false,
  ) {
    reconcileBackgroundTasksSnapshot({
      tasks: msg.tasks ?? [],
      hasDeferredResult,
      resolveByAnyId: (id) => this.resolveByAnyId(id),
      hasToolHint: (id) => this.toolHints.has(id),
      liveBackgroundTasks: this.liveBackgroundTasks,
      subagents: this.subagents.values(),
    });
  }

  // Handles SDK `task_progress` by updating the live single-line current step summary.
  private onTaskProgress(turn: Turn, msg: SDKTaskProgressMessage) {
    const toolUseId = msg.tool_use_id?.trim() || null;
    const taskId = msg.task_id.trim();
    if (!taskId && !toolUseId) return;
    if (
      this.isIgnoredNonSubagentTask(taskId, toolUseId, null, msg.subagent_type)
    ) {
      return;
    }
    this.host.markStarted(turn);
    const entry = this.ensureSubagent(
      turn,
      taskId || toolUseId || "",
      toolUseId,
    );
    if (taskId) {
      entry.taskId = taskId;
      this.setAlias(taskId, entry.nativeSubagentId);
    }
    if (toolUseId) {
      entry.parentToolCallId ??= toolUseId;
      this.setAlias(toolUseId, entry.nativeSubagentId);
    }
    if (isTerminalSubagentStatus(entry.status)) return;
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
    if (!taskId && !toolUseId) return;
    if (this.isIgnoredNonSubagentTask(taskId, toolUseId, msg.task_type)) {
      return;
    }
    if (msg.reason === "unfinished_at_resume") {
      const existing =
        (taskId ? this.resolveByAnyId(taskId) : undefined) ??
        (toolUseId ? this.resolveByAnyId(toolUseId) : undefined);
      const hasHint = Boolean(
        (toolUseId && this.toolHints.has(toolUseId)) ||
          (taskId && this.toolHints.has(taskId)),
      );
      if (
        !existing &&
        !hasHint &&
        !isBackgroundSubagentTask(msg.task_type, undefined, false)
      ) {
        return;
      }
    }
    this.host.markStarted(turn);
    const entry = this.ensureSubagent(
      turn,
      taskId || toolUseId || "",
      toolUseId,
    );
    if (taskId) {
      entry.taskId = taskId;
      this.setAlias(taskId, entry.nativeSubagentId);
    }
    if (toolUseId) {
      entry.parentToolCallId ??= toolUseId;
      this.setAlias(toolUseId, entry.nativeSubagentId);
    }
    const summary = msg.summary?.trim() || "";
    const compactSummary = summary ? compactTitle(summary) : null;
    const finalResultText =
      summary && msg.status === "completed" ? summary : null;
    if (taskId) this.liveBackgroundTasks.delete(taskId);
    const { nextStatus, nextError } = resolveTaskNotificationOutcome(
      msg.status,
      msg.reason,
      summary,
      entry.error,
    );
    if (isTerminalSubagentStatus(entry.status)) {
      const changed = backfillTerminalSubagentFields(entry, nextStatus, {
        error: nextStatus === "failed" ? nextError : null,
        finalResultText: nextStatus === "completed" ? finalResultText : null,
        currentStepSummary: compactSummary,
      });
      if (entry.activeHydrations === 0) {
        emitSubagentFinalSummaryFallback(this.host.emit, turn.id, entry);
      }
      if (changed) this.emitLifecycle(turn, entry);
      return;
    }
    this.settleSubagent(turn, entry, nextStatus, {
      error: nextError,
      finalResultText,
      currentStepSummary: compactSummary,
    });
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
      if (isTerminalSubagentStatus(entry.status)) return;
      if (!entry.taskId || entry.activeHydrations > 0) return;
      if (Date.now() - entry.lastHydratedAt < LIVE_HYDRATION_THROTTLE_MS) {
        return;
      }
    }
    const agentId = entry.taskId ?? entry.nativeSubagentId;
    if (!agentId.trim()) return;
    const gen = this.turnGeneration;
    entry.activeHydrations += 1;
    entry.lastHydratedAt = Date.now();
    const task = runTrackedSubagentHydration({
      entry,
      agentId,
      turnId: turn.id,
      isFinal,
      sessionId: this.host.getSessionId(),
      cwd: this.host.getCwd(),
      getSubagentMessagesFn: this.host.getSubagentMessagesFn,
      emit: this.host.emit,
      isTurnStillActive: () => this.turnGeneration === gen,
      onDirty: () => this.emitLifecycle(turn, entry),
    }).finally(() => {
      entry.activeHydrations = Math.max(0, entry.activeHydrations - 1);
      this.pendingHydrations.delete(task);
    });
    this.pendingHydrations.add(task);
  }

  // Records an alias while skipping redundant self-mappings.
  private setAlias(alias: string | null | undefined, canonical: string) {
    if (!alias || alias === canonical) return;
    this.aliasToCanonical.set(alias, canonical);
  }

  // Resolves an existing subagent by canonical ID, alias, or bounded fallback scan.
  private resolveByAnyId(id: string): TrackedSubagent | undefined {
    const canonical = this.aliasToCanonical.get(id) ?? id;
    const direct = this.subagents.get(canonical);
    if (direct) return direct;
    for (const entry of this.subagents.values()) {
      if (entry.taskId === id || entry.parentToolCallId === id) return entry;
    }
    return undefined;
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
        this.setAlias(parentToolCallId, existing.nativeSubagentId);
      }
      this.setAlias(primaryId, existing.nativeSubagentId);
      return existing;
    }
    const hint = parentToolCallId
      ? this.toolHints.get(parentToolCallId)
      : this.toolHints.get(primaryId);
    const entry = createTrackedSubagentEntry({
      nativeSubagentId: primaryId,
      taskId: null,
      parentToolCallId,
      name: hint?.name ?? "Subagent",
      role: hint?.role ?? null,
      taskTitle: hint?.taskTitle ?? null,
      promptPreview: hint?.promptPreview ?? null,
      isBackground: hint?.runInBackground ?? false,
    });
    this.subagents.set(entry.nativeSubagentId, entry);
    this.setAlias(primaryId, entry.nativeSubagentId);
    this.setAlias(parentToolCallId, entry.nativeSubagentId);
    this.emitLifecycle(turn, entry);
    return entry;
  }

  // Emits a `subagentLifecycle` provider event from the current tracked subagent state.
  private emitLifecycle(turn: Turn, entry: TrackedSubagent) {
    this.host.markStarted(turn);
    emitSubagentLifecycle(this.host.emit, turn.id, entry);
  }
}
