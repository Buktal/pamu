/**
 * Pure data model for the Call Trace workbench.
 * Merges persisted `ThreadTraceSnapshot` turns with live streaming `ThreadSnapshot` turns,
 * caches immutable terminal turn projections via `WeakMap<Turn, ...>`, and formats metrics.
 */

import {
  type CostConfidence,
  MAX_THREAD_TRACE_TURNS,
  type ThreadSnapshot,
  type ThreadTraceSnapshot,
  type ThreadUsageSummary,
  type Turn,
  type TurnItemDetail,
  type TurnTraceUsage,
} from "@pamu/contracts";
import type { TurnItemDetailEntry } from "@/agent/projection";
import {
  resolveReasoningDetailOverlay,
  resolveToolCallDetailOverlay,
} from "@/features/threads/turn/turnWorkModel";
import { formatUsageUsd } from "@/lib/format";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import {
  buildItemStep,
  buildPromptStep,
  getItemStartedAt,
  isTurnTerminal,
  resolveTerminalTurnEnd,
} from "./traceStepBuilders";
import type {
  BuiltTraceModel,
  TraceStepEntry,
  TraceTurnGroup,
} from "./traceTypes";

export {
  type BuiltTraceModel,
  formatSubagentTraceEntryLine,
  formatTracePromptPreview,
  type TraceOverviewMetrics,
  type TraceStepEntry,
  type TraceTurnGroup,
  userTurnStepId,
} from "./traceTypes";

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

// Overlays live `ThreadSnapshot` turns onto persisted turns and caps the result to `MAX_THREAD_TRACE_TURNS`.
export function mergeTraceTurnsBounded(
  trace: ThreadTraceSnapshot | null,
  liveSnapshot: ThreadSnapshot | null,
): { turns: Turn[]; trimmedCount: number } {
  const byId = new Map<string, Turn>();
  for (const turn of trace?.turns ?? []) {
    byId.set(turn.id, turn);
  }
  if (liveSnapshot && (trace === null || liveSnapshot.seq > trace.seq)) {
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
        !isTurnTerminal(existing.status) &&
        (isTurnTerminal(liveTurn.status) ||
          liveTurn.items.length > existing.items.length ||
          (liveTurn.items.length === existing.items.length &&
            liveTurn.response.length >= existing.response.length))
      ) {
        byId.set(liveTurn.id, liveTurn);
      } else if (
        isTurnTerminal(existing.status) &&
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

interface CachedTerminalTurnTrace {
  ordinal: number;
  usage: TurnTraceUsage | null;
  group: TraceTurnGroup;
  toolCallCount: number;
  subagentCount: number;
  anomalyCount: number;
}

// Reuses projected steps and lowercased searchText for immutable terminal turns across live ticks.
const TERMINAL_TURN_TRACE_CACHE = new WeakMap<Turn, CachedTerminalTurnTrace>();

// Builds one turn group's normalized trace steps and summary counters.
function buildSingleTurnTrace(
  turn: Turn,
  ordinal: number,
  usage: TurnTraceUsage | null,
  nowMs: number,
): CachedTerminalTurnTrace {
  const terminal = isTurnTerminal(turn.status);
  const turnEnd = terminal ? resolveTerminalTurnEnd(turn) : nowMs;
  const elapsed =
    usage?.durationMs !== null && usage?.durationMs !== undefined
      ? Math.max(0, usage.durationMs)
      : Math.max(0, turnEnd - turn.startedAt);

  const steps: TraceStepEntry[] = [
    buildPromptStep(turn, ordinal, elapsed, usage),
  ];
  let toolCallCount = 0;
  let subagentCount = 0;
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
      nowMs,
      usage,
    );
    if (step.kind === "tool_call") toolCallCount += 1;
    if (step.kind === "subagent_summary") subagentCount += 1;
    steps.push(step);
  }
  const anomalyCount = steps.filter((step) => step.isAnomaly).length;
  return {
    ordinal,
    usage,
    toolCallCount,
    subagentCount,
    anomalyCount,
    group: {
      turn,
      ordinal,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      durationMs: elapsed,
      usage,
      anomalyCount,
      steps,
    },
  };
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
    const terminal = isTurnTerminal(turn.status);
    if (!terminal) isLive = true;

    let projected: CachedTerminalTurnTrace | undefined;
    if (terminal) {
      const cached = TERMINAL_TURN_TRACE_CACHE.get(turn);
      if (cached && cached.ordinal === ordinal && cached.usage === usage) {
        projected = cached;
      }
    }
    if (!projected) {
      projected = buildSingleTurnTrace(turn, ordinal, usage, params.nowMs);
      const cacheable =
        terminal &&
        projected.group.steps.every(
          (step) => step.status !== "running" && step.completedAt !== null,
        );
      if (cacheable) {
        TERMINAL_TURN_TRACE_CACHE.set(turn, projected);
      }
    }

    activeDurationMs += projected.group.durationMs;
    toolCallCount += projected.toolCallCount;
    subagentCount += projected.subagentCount;
    anomalyCount += projected.anomalyCount;
    allSteps.push(...projected.group.steps);
    groups.push(projected.group);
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

// Extracts a plain-text copyable representation of the currently inspected trace step.
export function extractCopyableTracePayload(
  step: TraceStepEntry,
  detail: TurnItemDetail | null | undefined,
): string {
  if (step.kind === "user_turn") {
    const parsed = parsePromptSelectionQuotes(step.turn.prompt);
    return [
      ...parsed.quotes.map((quote) => `> ${quote.text}`),
      parsed.visiblePrompt.trim(),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const item = step.item;
  if (!item) return step.preview;
  const detailEntry: TurnItemDetailEntry | null = detail
    ? {
        status: "loaded",
        detail,
        error: null,
      }
    : null;
  if (item.kind === "permission_rule_audit") {
    return [`$ ${item.command}`, `${item.effect}: ${item.pattern}`].join("\n");
  }
  if (item.kind === "tool_call") {
    const resolved = resolveToolCallDetailOverlay(item, detailEntry);
    return [
      item.command ? `$ ${item.command}` : null,
      resolved.input,
      resolved.output,
      resolved.result,
      resolved.error,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  if (item.kind === "reasoning") {
    return resolveReasoningDetailOverlay(item, detailEntry).text;
  }
  if (item.kind === "assistant_text") return item.text;
  if (item.kind === "user_steer") return item.prompt;
  if (item.kind === "subagent_summary") {
    return [item.promptPreview, item.summary, item.error]
      .filter(Boolean)
      .join("\n\n");
  }
  if (item.kind === "compaction") {
    return (
      [item.summary, item.error].filter(Boolean).join("\n\n") || step.preview
    );
  }
  if (item.kind === "plan_update") {
    return (
      [
        item.explanation,
        ...item.steps.map(
          (planStep) => `[${planStep.status}] ${planStep.content}`,
        ),
      ]
        .filter(Boolean)
        .join("\n") || step.preview
    );
  }
  if (item.kind === "failure") {
    return [item.detail.summary, item.detail.errorId, item.detail.rawDetail]
      .filter(Boolean)
      .join("\n\n");
  }
  return step.preview;
}
