/**
 * Leaf types and pure formatting helpers shared by the Call Trace step builders and data model.
 * Kept cycle-free so `traceStepBuilders.ts` and `traceModel.ts` form a strict DAG.
 */

import type {
  CostConfidence,
  SubagentTraceEntry,
  Turn,
  TurnItem,
  TurnTraceUsage,
} from "@pamu/contracts";
import { firstNonEmptyLine } from "@/features/threads/turn/turnWorkModel";
import { formatPromptSelectionPreview } from "@/lib/selection-quotes";

export type TraceStepKind =
  | "user_turn"
  | "user_steer"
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

// Formats a turn prompt into a single clean preview line without leaking raw `pamu-quote` JSON fences.
export function formatTracePromptPreview(rawPrompt: string): string {
  return formatPromptSelectionPreview(rawPrompt, "first-line");
}

// Summarizes one nested `SubagentTraceEntry` into a single concise monospace line.
export function formatSubagentTraceEntryLine(
  entry: SubagentTraceEntry,
): string {
  return (
    firstNonEmptyLine(entry.title) ??
    firstNonEmptyLine(entry.toolName) ??
    firstNonEmptyLine(entry.text) ??
    firstNonEmptyLine(entry.inputPreview) ??
    firstNonEmptyLine(entry.output) ??
    firstNonEmptyLine(entry.error) ??
    entry.kind
  );
}

// Builds the stable synthetic step identifier representing a turn's user input and context row.
export function userTurnStepId(turnId: string): string {
  return `turn:${turnId}:prompt`;
}
