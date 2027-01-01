/**
 * Pure step-builder helpers projecting persisted/live `Turn` items into normalized `TraceStepEntry` records.
 */

import type { Turn, TurnItem, TurnTraceUsage } from "@pamu/contracts";
import {
  deriveToolDisplaySummary,
  firstNonEmptyLine,
} from "@/features/threads/turn/turnWorkModel";
import { normalizeReportableErrorId } from "@/lib/feedbackLinks";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import {
  formatSubagentTraceEntryLine,
  formatTracePromptPreview,
  type TraceStepEntry,
  type TraceStepStatus,
  userTurnStepId,
} from "./traceTypes";

// Returns true for synthetic restart/exit interruption records that are not reportable failures.
function isSyntheticInterruption(
  turn: Turn,
  detail: { code?: string | null; errorId?: string | null } | null,
): boolean {
  return (
    turn.status === "interrupted" &&
    detail !== null &&
    (detail.code === "interrupted" ||
      normalizeReportableErrorId(detail.errorId, turn.id) === null)
  );
}

// Maps a raw `TurnStatus` into the simplified four-state trace step indicator.
function mapTurnStatus(status: Turn["status"]): TraceStepStatus {
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  if (status === "completed") return "completed";
  return "running";
}

// Returns true when a turn has reached one of its terminal execution states.
export function isTurnTerminal(status: Turn["status"]): boolean {
  return (
    status === "completed" || status === "failed" || status === "interrupted"
  );
}

// Returns the start epoch timestamp of a `TurnItem` across all variants.
export function getItemStartedAt(item: TurnItem): number {
  return item.kind === "tool_call" || item.kind === "subagent_summary"
    ? item.startedAt
    : item.createdAt;
}

// Returns a deterministic fallback end timestamp for terminal turns missing `completedAt`.
export function resolveTerminalTurnEnd(turn: Turn): number {
  if (turn.completedAt !== null) return turn.completedAt;
  let latest = turn.startedAt;
  for (const item of turn.items) {
    const itemStart = getItemStartedAt(item);
    if (itemStart > latest) latest = itemStart;
    if (
      (item.kind === "tool_call" ||
        item.kind === "reasoning" ||
        item.kind === "compaction") &&
      item.completedAt !== null &&
      item.completedAt > latest
    ) {
      latest = item.completedAt;
    } else if (
      item.kind === "subagent_summary" &&
      item.endedAt !== null &&
      item.endedAt > latest
    ) {
      latest = item.endedAt;
    }
  }
  return latest;
}

// Builds a `TraceStepEntry` from a `tool_call` item.
function buildToolStep(
  id: string,
  turn: Turn,
  ordinal: number,
  item: Extract<TurnItem, { kind: "tool_call" }>,
  nowMs: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  const failed =
    item.status === "failed" ||
    (typeof item.exitCode === "number" && item.exitCode !== 0) ||
    Boolean(item.error);
  const turnTerminal = isTurnTerminal(turn.status);
  const status: TraceStepStatus = failed
    ? "failed"
    : item.status === "running"
      ? turnTerminal
        ? "interrupted"
        : "running"
      : "completed";
  const end =
    item.completedAt ?? (turnTerminal ? resolveTerminalTurnEnd(turn) : null);
  return {
    id,
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "tool_call",
    item,
    turn,
    status,
    isAnomaly: failed,
    startedAt: item.startedAt,
    completedAt: end,
    durationMs: Math.max(0, (end ?? nowMs) - item.startedAt),
    title: item.title.trim() || item.toolName,
    preview: deriveToolDisplaySummary(item),
    searchText: [
      item.toolName,
      item.title,
      item.command,
      item.input,
      item.output,
      item.result,
      item.error,
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
    usage,
  };
}

// Builds a `TraceStepEntry` from a `subagent_summary` item.
function buildSubagentStep(
  id: string,
  turn: Turn,
  ordinal: number,
  item: Extract<TurnItem, { kind: "subagent_summary" }>,
  nowMs: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  const active =
    item.status === "pending" ||
    item.status === "running" ||
    item.status === "waiting";
  const failed = item.status === "failed" || Boolean(item.error);
  const turnTerminal = isTurnTerminal(turn.status);
  const status: TraceStepStatus = failed
    ? "failed"
    : item.status === "cancelled" || item.status === "interrupted"
      ? "interrupted"
      : active
        ? turnTerminal
          ? "interrupted"
          : "running"
        : "completed";
  const end =
    item.endedAt ?? (turnTerminal ? resolveTerminalTurnEnd(turn) : null);
  const label = item.taskTitle?.trim() || item.role?.trim() || item.name;
  return {
    id,
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "subagent_summary",
    item,
    turn,
    status,
    isAnomaly: failed,
    startedAt: item.startedAt,
    completedAt: end,
    durationMs: Math.max(0, (end ?? nowMs) - item.startedAt),
    title: item.name,
    preview: firstNonEmptyLine(item.summary) ?? label,
    searchText: [
      item.name,
      item.role,
      item.taskTitle,
      item.promptPreview,
      item.summary,
      item.error,
      ...item.traceItems.map(formatSubagentTraceEntryLine),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
    usage,
  };
}

// Builds a `TraceStepEntry` from reasoning, assistant text, or failure items.
function buildContentOrFailureStep(
  id: string,
  turn: Turn,
  ordinal: number,
  item: Extract<TurnItem, { kind: "reasoning" | "assistant_text" | "failure" }>,
  nextItemStartedAt: number | null,
  nowMs: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  const turnDone = isTurnTerminal(turn.status);
  if (item.kind === "reasoning") {
    const end =
      item.completedAt ?? (turnDone ? resolveTerminalTurnEnd(turn) : null);
    return {
      id,
      turnId: turn.id,
      turnOrdinal: ordinal,
      kind: "reasoning",
      item,
      turn,
      status: !turnDone && item.completedAt === null ? "running" : "completed",
      isAnomaly: false,
      startedAt: item.createdAt,
      completedAt: end,
      durationMs: Math.max(0, (end ?? nowMs) - item.createdAt),
      title: "reasoning",
      preview: firstNonEmptyLine(item.text) ?? "",
      searchText: item.text.toLowerCase(),
      usage,
    };
  }
  if (item.kind === "failure") {
    const syntheticInterrupt = isSyntheticInterruption(turn, item.detail);
    return {
      id,
      turnId: turn.id,
      turnOrdinal: ordinal,
      kind: "failure",
      item,
      turn,
      status: syntheticInterrupt ? "interrupted" : "failed",
      isAnomaly: !syntheticInterrupt,
      startedAt: item.createdAt,
      completedAt: item.createdAt,
      durationMs: 0,
      title: item.detail.code ?? item.detail.category,
      preview: firstNonEmptyLine(item.detail.summary) ?? "",
      searchText: [
        item.detail.category,
        item.detail.code,
        item.detail.summary,
        normalizeReportableErrorId(item.detail.errorId, turn.id),
        item.detail.rawDetail,
      ]
        .filter(Boolean)
        .join("\n")
        .toLowerCase(),
      usage,
    };
  }
  const isStreaming = !turnDone && nextItemStartedAt === null;
  const end =
    nextItemStartedAt ??
    (turnDone ? (turn.completedAt ?? item.createdAt) : null);
  return {
    id,
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "assistant_text",
    item,
    turn,
    status: isStreaming ? "running" : "completed",
    isAnomaly: false,
    startedAt: item.createdAt,
    completedAt: end,
    durationMs: Math.max(0, (end ?? nowMs) - item.createdAt),
    title: "assistant_text",
    preview: firstNonEmptyLine(item.text) ?? "",
    searchText: item.text.toLowerCase(),
    usage,
  };
}

// Builds a `TraceStepEntry` from a `permission_rule_audit` item.
function buildPermissionRuleAuditStep(
  id: string,
  turn: Turn,
  ordinal: number,
  item: Extract<TurnItem, { kind: "permission_rule_audit" }>,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  return {
    id,
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "permission_rule_audit",
    item,
    turn,
    status: "completed",
    isAnomaly: item.effect === "deny",
    startedAt: item.createdAt,
    completedAt: item.createdAt,
    durationMs: 0,
    title: "permission_rule_audit",
    preview: `${item.effect}: ${item.command} (${item.pattern})`,
    searchText: [item.effect, item.pattern, item.command]
      .join("\n")
      .toLowerCase(),
    usage,
  };
}

// Builds a `TraceStepEntry` for compaction items, clamping terminal turns to deterministic end timestamps.
function buildCompactionItemStep(
  id: string,
  turn: Turn,
  ordinal: number,
  item: Extract<TurnItem, { kind: "compaction" }>,
  nowMs: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  const failed = item.status === "failed" || Boolean(item.error);
  const turnTerminal = isTurnTerminal(turn.status);
  const rawActive = item.status === "running" || item.status === "queued";
  const active = rawActive && !turnTerminal;
  const end =
    item.completedAt ??
    (active
      ? null
      : turnTerminal && rawActive
        ? resolveTerminalTurnEnd(turn)
        : item.createdAt);
  const status = failed
    ? "failed"
    : active
      ? "running"
      : rawActive
        ? "interrupted"
        : "completed";
  return {
    id,
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "compaction",
    item,
    turn,
    status,
    isAnomaly: failed,
    startedAt: item.createdAt,
    completedAt: end,
    durationMs: Math.max(0, (end ?? nowMs) - item.createdAt),
    title: "compaction",
    preview: firstNonEmptyLine(item.summary ?? item.error) ?? "",
    searchText: [item.summary, item.error, item.customInstructions]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
    usage,
  };
}

// Builds a `TraceStepEntry` from compaction, plan update, handoff, or fork notice items.
function buildLifecycleItemStep(
  id: string,
  turn: Turn,
  ordinal: number,
  item: Extract<
    TurnItem,
    { kind: "compaction" | "plan_update" | "handoff" | "fork_notice" }
  >,
  nowMs: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  if (item.kind === "compaction") {
    return buildCompactionItemStep(id, turn, ordinal, item, nowMs, usage);
  }
  if (item.kind === "plan_update") {
    return {
      id,
      turnId: turn.id,
      turnOrdinal: ordinal,
      kind: "plan_update",
      item,
      turn,
      status: "completed",
      isAnomaly: false,
      startedAt: item.createdAt,
      completedAt: item.createdAt,
      durationMs: 0,
      title: "plan_update",
      preview:
        firstNonEmptyLine(item.explanation) ??
        item.steps.map((s) => s.content)[0] ??
        "",
      searchText: [item.explanation, ...item.steps.map((s) => s.content)]
        .filter(Boolean)
        .join("\n")
        .toLowerCase(),
      usage,
    };
  }
  if (item.kind === "handoff") {
    return {
      id,
      turnId: turn.id,
      turnOrdinal: ordinal,
      kind: "handoff",
      item,
      turn,
      status: "completed",
      isAnomaly: false,
      startedAt: item.createdAt,
      completedAt: item.createdAt,
      durationMs: 0,
      title: "handoff",
      preview: `${item.fromProviderId} → ${item.toProviderId}`,
      searchText: [
        item.fromProviderId,
        item.toProviderId,
        item.fromInstanceId,
        item.toInstanceId,
      ]
        .join("\n")
        .toLowerCase(),
      usage,
    };
  }
  const forkTitle = item.sourceThreadTitle ?? item.sourceThreadId;
  return {
    id,
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "fork_notice",
    item,
    turn,
    status: "completed",
    isAnomaly: false,
    startedAt: item.createdAt,
    completedAt: item.createdAt,
    durationMs: 0,
    title: "fork_notice",
    preview: forkTitle,
    searchText: forkTitle.toLowerCase(),
    usage,
  };
}

// Dispatches a single `TurnItem` into its normalized `TraceStepEntry`.
export function buildItemStep(
  turn: Turn,
  ordinal: number,
  item: TurnItem,
  nextItemStartedAt: number | null,
  nowMs: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  const id = `turn:${turn.id}:item:${item.id}`;
  if (item.kind === "tool_call") {
    return buildToolStep(id, turn, ordinal, item, nowMs, usage);
  }
  if (item.kind === "subagent_summary") {
    return buildSubagentStep(id, turn, ordinal, item, nowMs, usage);
  }
  if (
    item.kind === "reasoning" ||
    item.kind === "assistant_text" ||
    item.kind === "failure"
  ) {
    return buildContentOrFailureStep(
      id,
      turn,
      ordinal,
      item,
      nextItemStartedAt,
      nowMs,
      usage,
    );
  }
  if (item.kind === "permission_rule_audit") {
    return buildPermissionRuleAuditStep(id, turn, ordinal, item, usage);
  }
  if (item.kind === "user_steer") {
    const parsed = parsePromptSelectionQuotes(item.prompt);
    const completedAt =
      item.status === "pending" && !isTurnTerminal(turn.status)
        ? null
        : (item.settledAt ?? item.createdAt);
    return {
      id,
      turnId: turn.id,
      turnOrdinal: ordinal,
      kind: "user_steer",
      item,
      turn,
      status:
        item.status === "rejected"
          ? "failed"
          : item.status === "pending"
            ? "running"
            : "completed",
      isAnomaly: item.status === "rejected",
      startedAt: item.createdAt,
      completedAt,
      durationMs: Math.max(0, (completedAt ?? nowMs) - item.createdAt),
      title: "user_steer",
      preview: formatTracePromptPreview(item.prompt),
      searchText: [parsed.visiblePrompt, item.reason]
        .filter(Boolean)
        .join("\n")
        .toLowerCase(),
      usage,
    };
  }
  return buildLifecycleItemStep(id, turn, ordinal, item, nowMs, usage);
}

// Builds the synthetic lead prompt step for one turn group.
export function buildPromptStep(
  turn: Turn,
  ordinal: number,
  elapsed: number,
  usage: TurnTraceUsage | null,
): TraceStepEntry {
  const turnHasFailure =
    turn.status === "failed" ||
    (turn.failure !== null && !isSyntheticInterruption(turn, turn.failure));
  const hasFailureItem = turn.items.some((item) => item.kind === "failure");
  const promptPreview = formatTracePromptPreview(turn.prompt);
  const parsedPrompt = parsePromptSelectionQuotes(turn.prompt);
  return {
    id: userTurnStepId(turn.id),
    turnId: turn.id,
    turnOrdinal: ordinal,
    kind: "user_turn",
    item: null,
    turn,
    status: mapTurnStatus(turn.status),
    isAnomaly: turnHasFailure && !hasFailureItem,
    startedAt: turn.startedAt,
    completedAt: isTurnTerminal(turn.status)
      ? resolveTerminalTurnEnd(turn)
      : null,
    durationMs: elapsed,
    title: `turn-${ordinal}`,
    preview: promptPreview,
    searchText: [
      parsedPrompt.visiblePrompt,
      ...parsedPrompt.quotes.map((quote) => quote.text),
      turn.modelId,
      turn.provider,
      normalizeReportableErrorId(turn.failure?.errorId, turn.id),
      turn.failure?.summary,
      ...turn.references.map((ref) => ref.relativePath),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
    usage,
  };
}
