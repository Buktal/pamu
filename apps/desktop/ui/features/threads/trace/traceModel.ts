/**
 * Pure data model for the Call Trace workbench.
 * Merges persisted `ThreadTraceSnapshot` turns with live streaming `ThreadSnapshot` turns,
 * projects every turn into inspectable steps with timing and anomaly flags, and formats metrics.
 */

import {
  type CostConfidence,
  MAX_THREAD_TRACE_TURNS,
  type SubagentTraceEntry,
  type ThreadSnapshot,
  type ThreadTraceSnapshot,
  type ThreadUsageSummary,
  type Turn,
  type TurnItem,
  type TurnTraceUsage,
} from "@pamu/contracts";
import {
  deriveToolDisplaySummary,
  firstNonEmptyLine,
} from "@/features/threads/turn/turnWorkModel";
import { normalizeReportableErrorId } from "@/lib/feedbackLinks";
import { formatUsageUsd } from "@/lib/format";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";

// Formats a turn prompt into a single clean preview line without leaking raw `pamu-quote` JSON fences.
export function formatTracePromptPreview(rawPrompt: string): string {
  const parsed = parsePromptSelectionQuotes(rawPrompt);
  const visible = firstNonEmptyLine(parsed.visiblePrompt);
  if (visible) return visible;
  const firstQuote = parsed.quotes[0];
  if (!firstQuote) return "";
  if (firstQuote.sourceKind === "pptx" && firstQuote.pptxElement?.comment) {
    return firstNonEmptyLine(firstQuote.pptxElement.comment) ?? "";
  }
  if (firstQuote.sourceKind === "web" && firstQuote.webElement) {
    return `<${firstQuote.webElement.tagName}> ${firstQuote.webElement.selector}`;
  }
  return firstNonEmptyLine(firstQuote.text) ?? "";
}

// Returns true for synthetic restart/exit interruption records that are not reportable failures.
function isSyntheticInterruption(
  turn: Turn,
  detail: { code?: string | null; errorId?: string | null } | null,
): boolean {
  return (
    turn.status === "interrupted" &&
    detail !== null &&
    (detail.code === "interrupted" ||
      normalizeReportableErrorId(detail.errorId) === null)
  );
}

export type TraceStepKind =
  | "user_turn"
  | "reasoning"
  | "tool_call"
  | "subagent_summary"
  | "assistant_text"
  | "plan_update"
  | "compaction"
  | "handoff"
  | "fork_notice"
  | "permission_rule_audit"
  | "failure";

export type TraceStepStatus =
  "running" | "completed" | "failed" | "interrupted";

export interface TraceStepEntry {
  id: string;
  turnId: string;
  turnOrdinal: number;
  kind: TraceStepKind;
  item: TurnItem | null;
  turn: Turn;
  status: TraceStepStatus;
  isAnomaly: boolean;
  startedAt: number;
  completedAt: number | null;
  durationMs: number;
  title: string;
  preview: string;
  searchText: string;
  usage: TurnTraceUsage | null;
}

export interface TraceTurnGroup {
  turn: Turn;
  ordinal: number;
  startedAt: number;
  completedAt: number | null;
  durationMs: number;
  usage: TurnTraceUsage | null;
  anomalyCount: number;
  steps: TraceStepEntry[];
}

export interface TraceOverviewMetrics {
  activeDurationMs: number;
  isLive: boolean;
  turnCount: number;
  toolCallCount: number;
  subagentCount: number;
  anomalyCount: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cacheHitRate: number | null;
  costConfidence: CostConfidence;
  costNanodollars: number | null;
  latestModelId: string | null;
  hasUsage: boolean;
}

export interface BuiltTraceModel {
  groups: TraceTurnGroup[];
  steps: TraceStepEntry[];
  metrics: TraceOverviewMetrics;
}

// Summarizes one nested `SubagentTraceEntry` into a single concise monospace line.
export function formatSubagentTraceEntryLine(
  entry: SubagentTraceEntry,
): string {
  const headline =
    firstNonEmptyLine(entry.title) ??
    firstNonEmptyLine(entry.toolName) ??
    firstNonEmptyLine(entry.text) ??
    firstNonEmptyLine(entry.inputPreview) ??
    firstNonEmptyLine(entry.output) ??
    firstNonEmptyLine(entry.error) ??
    entry.kind;
  return headline;
}

// Formats a millisecond span into crisp monospace units (`18ms`, `1.42s`, `2m 14s`).
export function formatTraceDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return `${safe}ms`;
  if (safe < 60_000) return `${(safe / 1_000).toFixed(safe < 10_000 ? 2 : 1)}s`;
  const totalSeconds = Math.round(safe / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

// Formats an epoch millisecond timestamp as local `HH:mm:ss.SSS`.
export function formatTraceClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

// Formats honest three-state spend with a `~` prefix for estimated values.
export function formatTraceSpend(
  nanodollars: number | null | undefined,
  confidence: CostConfidence,
  unknownLabel: string,
): string {
  const formatted = formatUsageUsd(nanodollars, confidence, unknownLabel);
  if (formatted === unknownLabel) return formatted;
  return confidence === "estimated" ? `~${formatted}` : formatted;
}

// Builds the stable synthetic step identifier representing a turn's user input and context row.
export function userTurnStepId(turnId: string): string {
  return `turn:${turnId}:prompt`;
}

// Maps a raw `TurnStatus` into the simplified four-state trace step indicator.
function mapTurnStatus(status: Turn["status"]): TraceStepStatus {
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  if (status === "completed") return "completed";
  return "running";
}

// Returns true when a turn has reached one of its terminal execution states.
function isTurnTerminal(status: Turn["status"]): boolean {
  return (
    status === "completed" || status === "failed" || status === "interrupted"
  );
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
  const status: TraceStepStatus = failed
    ? "failed"
    : item.status === "running"
      ? "running"
      : "completed";
  const end =
    item.completedAt ?? (isTurnTerminal(turn.status) ? turn.completedAt : null);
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
  const status: TraceStepStatus = failed
    ? "failed"
    : item.status === "cancelled" || item.status === "interrupted"
      ? "interrupted"
      : active
        ? "running"
        : "completed";
  const end =
    item.endedAt ?? (isTurnTerminal(turn.status) ? turn.completedAt : null);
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

// Returns the start epoch timestamp of a `TurnItem` across all variants.
function getItemStartedAt(item: TurnItem): number {
  return item.kind === "tool_call" || item.kind === "subagent_summary"
    ? item.startedAt
    : item.createdAt;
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
    const end = item.completedAt ?? (turnDone ? turn.completedAt : null);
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
        normalizeReportableErrorId(item.detail.errorId),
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
    const failed = item.status === "failed" || Boolean(item.error);
    const active = item.status === "running" || item.status === "queued";
    const end = item.completedAt ?? (active ? null : item.createdAt);
    return {
      id,
      turnId: turn.id,
      turnOrdinal: ordinal,
      kind: "compaction",
      item,
      turn,
      status: failed ? "failed" : active ? "running" : "completed",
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
function buildItemStep(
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
  return buildLifecycleItemStep(id, turn, ordinal, item, nowMs, usage);
}

// Builds the synthetic lead prompt step for one turn group.
function buildPromptStep(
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
    completedAt: turn.completedAt,
    durationMs: elapsed,
    title: `turn-${ordinal}`,
    preview: promptPreview,
    searchText: [
      parsedPrompt.visiblePrompt,
      ...parsedPrompt.quotes.map((quote) => quote.text),
      turn.modelId,
      turn.provider,
      normalizeReportableErrorId(turn.failure?.errorId),
      turn.failure?.summary,
      ...turn.references.map((ref) => ref.relativePath),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
    usage,
  };
}

// Overlays live `ThreadSnapshot` turns onto persisted turns and caps the result to `MAX_THREAD_TRACE_TURNS`.
export function mergeTraceTurnsBounded(
  trace: ThreadTraceSnapshot | null,
  liveSnapshot: ThreadSnapshot | null,
): { turns: Turn[]; trimmedCount: number } {
  const byId = new Map<string, Turn>();
  for (const turn of trace?.turns ?? []) {
    byId.set(turn.id, turn);
  }
  if (liveSnapshot) {
    for (const liveTurn of liveSnapshot.turns) {
      const existing = byId.get(liveTurn.id);
      if (!existing) {
        byId.set(liveTurn.id, liveTurn);
        continue;
      }
      if (isTurnTerminal(existing.status) && !isTurnTerminal(liveTurn.status)) {
        continue;
      }
      if (
        !isTurnTerminal(existing.status) ||
        liveTurn.items.length > existing.items.length
      ) {
        byId.set(liveTurn.id, liveTurn);
      }
    }
  }
  const sorted = [...byId.values()].sort(
    (a, b) => a.ordinal - b.ordinal || a.startedAt - b.startedAt,
  );
  if (sorted.length <= MAX_THREAD_TRACE_TURNS) {
    return { turns: sorted, trimmedCount: 0 };
  }
  const trimmedCount = sorted.length - MAX_THREAD_TRACE_TURNS;
  return { turns: sorted.slice(trimmedCount), trimmedCount };
}

// Convenience wrapper returning bounded merged turns.
export function mergeTraceTurns(
  trace: ThreadTraceSnapshot | null,
  liveSnapshot: ThreadSnapshot | null,
): Turn[] {
  return mergeTraceTurnsBounded(trace, liveSnapshot).turns;
}

// Projects merged turns and usage rows into grouped steps plus overview KPI aggregates.
export function buildTraceModel(params: {
  turns: readonly Turn[];
  turnUsage: readonly TurnTraceUsage[];
  usageSummary: ThreadUsageSummary | null;
  nowMs: number;
}): BuiltTraceModel {
  const usageByTurn = new Map<string, TurnTraceUsage>();
  for (const row of params.turnUsage) {
    usageByTurn.set(row.turnId, row);
  }
  const groups: TraceTurnGroup[] = [];
  const allSteps: TraceStepEntry[] = [];
  let activeDurationMs = 0;
  let isLive = false;
  let toolCallCount = 0;
  let subagentCount = 0;
  let anomalyCount = 0;

  params.turns.forEach((turn, idx) => {
    const ordinal = turn.ordinal > 0 ? turn.ordinal : idx + 1;
    const usage = usageByTurn.get(turn.id) ?? null;
    if (!isTurnTerminal(turn.status)) isLive = true;
    const elapsed =
      usage?.durationMs !== null && usage?.durationMs !== undefined
        ? Math.max(0, usage.durationMs)
        : Math.max(0, (turn.completedAt ?? params.nowMs) - turn.startedAt);
    activeDurationMs += elapsed;

    const steps: TraceStepEntry[] = [
      buildPromptStep(turn, ordinal, elapsed, usage),
    ];
    for (let itemIdx = 0; itemIdx < turn.items.length; itemIdx += 1) {
      const item = turn.items[itemIdx];
      if (!item) continue;
      const nextItem = turn.items[itemIdx + 1];
      const nextItemStartedAt = nextItem ? getItemStartedAt(nextItem) : null;
      const step = buildItemStep(
        turn,
        ordinal,
        item,
        nextItemStartedAt,
        params.nowMs,
        usage,
      );
      if (step.kind === "tool_call") toolCallCount += 1;
      if (step.kind === "subagent_summary") subagentCount += 1;
      steps.push(step);
    }
    const groupAnomalies = steps.filter((step) => step.isAnomaly).length;
    anomalyCount += groupAnomalies;
    allSteps.push(...steps);
    groups.push({
      turn,
      ordinal,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      durationMs: elapsed,
      usage,
      anomalyCount: groupAnomalies,
      steps,
    });
  });

  const summary = params.usageSummary;
  return {
    groups,
    steps: allSteps,
    metrics: {
      activeDurationMs,
      isLive,
      turnCount: params.turns.length,
      toolCallCount,
      subagentCount,
      anomalyCount,
      totalTokens: summary?.tokens.totalTokens ?? 0,
      inputTokens: summary?.tokens.inputTokens ?? 0,
      outputTokens: summary?.tokens.outputTokens ?? 0,
      cacheReadTokens: summary?.tokens.cacheReadTokens ?? 0,
      cacheWriteTokens: summary?.tokens.cacheWriteTokens ?? 0,
      reasoningTokens: summary?.tokens.reasoningTokens ?? 0,
      cacheHitRate: summary?.cacheHitRate ?? null,
      costConfidence: summary?.cost.confidence ?? "unknown",
      costNanodollars: summary?.cost.totalPricedCostNanodollars ?? null,
      latestModelId:
        summary?.latestModelId ?? params.turns.at(-1)?.modelId ?? null,
      hasUsage: (summary?.turns ?? 0) > 0,
    },
  };
}

// Filters trace turn groups by case-insensitive keyword and optional anomaly-only toggle.
export function filterTraceTurnGroups(
  groups: readonly TraceTurnGroup[],
  query: string,
  onlyAnomalies: boolean,
): { groups: TraceTurnGroup[]; visibleSteps: TraceStepEntry[] } {
  const normalized = query.trim().toLowerCase();
  const filteredGroups: TraceTurnGroup[] = [];
  const visibleSteps: TraceStepEntry[] = [];

  for (const group of groups) {
    const steps = group.steps.filter((step) => {
      if (onlyAnomalies && !step.isAnomaly) return false;
      if (normalized.length === 0) return true;
      return (
        step.searchText.includes(normalized) ||
        step.preview.toLowerCase().includes(normalized) ||
        step.title.toLowerCase().includes(normalized)
      );
    });
    if (steps.length > 0) {
      filteredGroups.push({ ...group, steps });
      visibleSteps.push(...steps);
    }
  }

  return { groups: filteredGroups, visibleSteps };
}
