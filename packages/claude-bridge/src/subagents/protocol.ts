// Shared subagent payload helpers and normalized `subagentItemDelta` emitter for tracker and history hydration.
import type { SubagentStatus } from "@pamu/contracts";
import type { BridgeEvent } from "@/state";

const MAX_PROMPT_PREVIEW_CHARS = 512;

const BACKGROUND_SUBAGENT_TASK_TYPES = new Set([
  "local_agent",
  "remote_agent",
  "in_process_teammate",
  "local_workflow",
]);

// Returns true when a task type/metadata pair represents a subagent rather than a shell or monitor.
export function isBackgroundSubagentTask(
  taskType: string | undefined,
  subagentType: string | undefined,
  hasAgentToolHint = false,
): boolean {
  const normalized = taskType?.trim();
  if (normalized) return BACKGROUND_SUBAGENT_TASK_TYPES.has(normalized);
  return Boolean(subagentType?.trim()) || hasAgentToolHint;
}

// Returns true when a subagent has reached a terminal lifecycle status.
export function isTerminalSubagentStatus(status: SubagentStatus): boolean {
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

export interface SubagentItemDeltaPatch {
  itemId: string;
  kind:
    | "assistant_text"
    | "reasoning"
    | "tool_call"
    | "plan_update"
    | "failure";
  title?: string | null;
  rawToolName?: string | null;
  rawInput?: Record<string, unknown> | null;
  status?: "running" | "completed" | "failed" | null;
  textDelta?: string | null;
  inputPreview?: string | null;
  outputDelta?: string | null;
  error?: string | null;
  completed?: boolean;
}

// Emits a normalized `subagentItemDelta` bridge event through the injected session emitter.
export function emitSubagentItemDelta(
  emit: (event: BridgeEvent) => void,
  turnId: string,
  nativeSubagentId: string,
  patch: SubagentItemDeltaPatch,
): void {
  emit({
    type: "subagentItemDelta",
    turnId,
    delta: {
      nativeSubagentId,
      itemId: patch.itemId,
      kind: patch.kind,
      title: patch.title ?? null,
      rawToolName: patch.rawToolName ?? null,
      rawInput: patch.rawInput ?? null,
      status: patch.status ?? null,
      textDelta: patch.textDelta ?? null,
      inputPreview: patch.inputPreview ?? null,
      outputDelta: patch.outputDelta ?? null,
      error: patch.error ?? null,
      completed: patch.completed ?? false,
    },
  } satisfies BridgeEvent);
}

// Emits a normalized `subagentLifecycle` bridge event from the given snapshot fields.
export function emitSubagentLifecycle(
  emit: (event: BridgeEvent) => void,
  turnId: string,
  entry: {
    nativeSubagentId: string;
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
  },
): void {
  emit({
    type: "subagentLifecycle",
    turnId,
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

// Truncates a prompt string into a concise single-paragraph preview.
export function buildPromptPreview(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= MAX_PROMPT_PREVIEW_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1)}…`;
}

// Backfills missing fields on an already-terminal subagent only when the incoming outcome matches.
export function backfillTerminalSubagentFields(
  entry: {
    status: string;
    finalResultText: string | null;
    currentStepSummary: string | null;
    error: string | null;
  },
  incomingStatus: "completed" | "failed" | "cancelled" | "interrupted",
  patch: {
    finalResultText?: string | null;
    currentStepSummary?: string | null;
    error?: string | null;
  },
): boolean {
  let changed = false;
  if (
    entry.status === "completed" &&
    incomingStatus === "completed" &&
    !entry.finalResultText &&
    patch.finalResultText
  ) {
    entry.finalResultText = patch.finalResultText;
    changed = true;
  }
  if (
    entry.status === incomingStatus &&
    !entry.currentStepSummary &&
    patch.currentStepSummary
  ) {
    entry.currentStepSummary = patch.currentStepSummary;
    changed = true;
  }
  if (
    entry.status === "failed" &&
    incomingStatus === "failed" &&
    !entry.error &&
    patch.error
  ) {
    entry.error = patch.error;
    changed = true;
  }
  return changed;
}

// Resolves the target terminal status and error string for a `task_notification` frame.
export function resolveTaskNotificationOutcome(
  status: string,
  reason: string | undefined,
  summary: string,
  currentError: string | null,
): {
  nextStatus: "completed" | "failed" | "cancelled" | "interrupted";
  nextError: string | null;
} {
  const nextStatus =
    status === "completed"
      ? "completed"
      : status === "failed"
        ? "failed"
        : reason === "worker_restart"
          ? "interrupted"
          : "cancelled";
  const nextError =
    status === "failed" ? summary || currentError || "子 Agent 执行失败" : null;
  return { nextStatus, nextError };
}

export type TaskSystemSubtype =
  | "task_started"
  | "task_progress"
  | "task_updated"
  | "task_notification"
  | "background_tasks_changed";

// Returns whether a raw system message subtype belongs to the Claude task lifecycle stream.
export function isTaskSystemSubtype(
  subtype: unknown,
): subtype is TaskSystemSubtype {
  return (
    subtype === "task_started" ||
    subtype === "task_progress" ||
    subtype === "task_updated" ||
    subtype === "task_notification" ||
    subtype === "background_tasks_changed"
  );
}

// Extracts the trimmed `task_id` of an ambient or `skip_transcript` task frame that must be ignored.
export function extractIgnoredTaskId(message: object): string | null {
  const isAmbient = "ambient" in message && message.ambient === true;
  const skipTranscript =
    "skip_transcript" in message && message.skip_transcript === true;
  if (!isAmbient && !skipTranscript) return null;
  const rawId = "task_id" in message ? message.task_id : undefined;
  return typeof rawId === "string" ? rawId.trim() : "";
}

// Reconciles the live background subagent set from a `background_tasks_changed` snapshot.
export function reconcileBackgroundTasksSnapshot(params: {
  tasks: ReadonlyArray<{
    ambient?: boolean;
    task_id?: string;
    task_type?: string;
    subagent_type?: string;
  }>;
  hasDeferredResult: boolean;
  resolveByAnyId: (id: string) =>
    | {
        status: SubagentStatus;
        isBackground: boolean;
        seenInBackgroundSnapshot: boolean;
        isRemote: boolean;
        taskType: string | null;
      }
    | undefined;
  hasToolHint: (id: string) => boolean;
  liveBackgroundTasks: {
    clear: () => void;
    set: (key: string, value: true) => unknown;
  };
  subagents: Iterable<{
    isBackground: boolean;
    taskId: string | null;
    isRemote: boolean;
    seenInBackgroundSnapshot: boolean;
  }>;
}): void {
  const liveIds = new Set<string>();
  for (const task of params.tasks) {
    if (task.ambient === true) continue;
    const taskId = task.task_id?.trim();
    if (!taskId) continue;
    const entry = params.resolveByAnyId(taskId);
    if (entry && isTerminalSubagentStatus(entry.status)) continue;
    if (
      !isBackgroundSubagentTask(
        task.task_type,
        task.subagent_type,
        Boolean(entry) || params.hasToolHint(taskId),
      )
    ) {
      continue;
    }
    liveIds.add(taskId);
    if (entry) {
      entry.isBackground = true;
      entry.seenInBackgroundSnapshot = true;
      const rawTaskType =
        typeof task.task_type === "string" ? task.task_type.trim() : "";
      if (rawTaskType === "remote_agent") {
        entry.isRemote = true;
        entry.taskType = "remote_agent";
      } else if (rawTaskType && entry.taskType !== "remote_agent") {
        entry.isRemote = false;
        entry.taskType ??= rawTaskType;
      }
    }
  }
  params.liveBackgroundTasks.clear();
  for (const taskId of liveIds) params.liveBackgroundTasks.set(taskId, true);
  for (const entry of params.subagents) {
    if (
      entry.isBackground &&
      entry.taskId !== null &&
      !entry.isRemote &&
      !liveIds.has(entry.taskId)
    ) {
      if (
        entry.seenInBackgroundSnapshot ||
        (liveIds.size === 0 && params.hasDeferredResult)
      ) {
        entry.isBackground = false;
      } else {
        params.liveBackgroundTasks.set(entry.taskId, true);
      }
    }
  }
}

// Emits the one-shot `final-summary` assistant text fallback when a completed subagent has no text output yet.
export function emitSubagentFinalSummaryFallback(
  emit: (event: BridgeEvent) => void,
  turnId: string,
  entry: {
    nativeSubagentId: string;
    status: SubagentStatus;
    finalResultText: string | null;
    emittedAssistantText: boolean;
    hasDetailedStream: boolean;
    hydratedKeys: {
      has(key: string): boolean;
      set(key: string, value: true): unknown;
    };
  },
): boolean {
  if (
    entry.status !== "completed" ||
    !entry.finalResultText ||
    entry.emittedAssistantText ||
    entry.hydratedKeys.has("final-summary")
  ) {
    return false;
  }
  entry.hydratedKeys.set("final-summary", true);
  emitSubagentItemDelta(emit, turnId, entry.nativeSubagentId, {
    itemId: "final-summary",
    kind: "assistant_text",
    textDelta: entry.finalResultText,
    completed: true,
  });
  entry.emittedAssistantText = true;
  entry.hasDetailedStream = true;
  return true;
}
