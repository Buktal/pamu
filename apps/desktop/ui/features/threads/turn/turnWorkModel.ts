/**
 * Pure presentation models for turn work segmentation, two-level activity grouping, completed-turn work folding,
 * tool summary extraction, elapsed work duration formatting, and ANSI output box scroll-follow behavior.
 */

import type { AnsiSpan, ToolKind, Turn, TurnItem } from "@pamu/contracts";
import type { TurnItemDetailEntry } from "@/agent/projection";

export type WorkTurnItem = Extract<
  TurnItem,
  { kind: "reasoning" | "tool_call" | "plan_update" }
>;

export type ToolCallTurnItem = Extract<TurnItem, { kind: "tool_call" }>;
export type ReasoningTurnItem = Extract<TurnItem, { kind: "reasoning" }>;
export type PlanUpdateTurnItem = Extract<TurnItem, { kind: "plan_update" }>;
export type CompactionTurnItem = Extract<TurnItem, { kind: "compaction" }>;
export type HandoffTurnItem = Extract<TurnItem, { kind: "handoff" }>;
export type ForkNoticeTurnItem = Extract<TurnItem, { kind: "fork_notice" }>;
export type SubagentSummaryTurnItem = Extract<
  TurnItem,
  { kind: "subagent_summary" }
>;
export type PermissionRuleAuditTurnItem = Extract<
  TurnItem,
  { kind: "permission_rule_audit" }
>;
export type UserSteerTurnItem = Extract<TurnItem, { kind: "user_steer" }>;

export interface WorkItemSummary {
  counts: Record<ToolKind, number>;
  reasoningCount: number;
  planUpdateCount: number;
  totalCount: number;
  isRunning: boolean;
  latestActiveItem: WorkTurnItem | null;
}

export type TurnContentSegment =
  | {
      kind: "assistant_text";
      id: string;
      text: string;
    }
  | {
      kind: "tool_call";
      id: string;
      item: ToolCallTurnItem;
    }
  | {
      kind: "reasoning";
      id: string;
      item: ReasoningTurnItem;
    }
  | {
      kind: "plan_update";
      id: string;
      item: PlanUpdateTurnItem;
    }
  | {
      kind: "compaction";
      id: string;
      item: CompactionTurnItem;
    }
  | {
      kind: "handoff";
      id: string;
      item: HandoffTurnItem;
    }
  | {
      kind: "fork_notice";
      id: string;
      item: ForkNoticeTurnItem;
    }
  | {
      kind: "subagent_summary";
      id: string;
      item: SubagentSummaryTurnItem;
    }
  | {
      kind: "permission_rule_audit";
      id: string;
      item: PermissionRuleAuditTurnItem;
    }
  | { kind: "user_steer"; id: string; item: UserSteerTurnItem }
  | {
      kind: "activity_group";
      id: string;
      items: WorkTurnItem[];
      isRunning: boolean;
      latestActiveItem: WorkTurnItem | null;
      summary: WorkItemSummary;
    };

export interface CompletedWorkFold {
  id: string;
  durationMs: number;
  workItemCount: number;
  segments: TurnContentSegment[];
}

export interface TurnWorkPresentation {
  workFold: CompletedWorkFold | null;
  segments: TurnContentSegment[];
  hasActiveRunningWork: boolean;
  contentLength: number;
}

export interface BuildTurnWorkOptions {
  hasPendingInteraction?: boolean;
}

export interface ResolvedToolCallFields {
  input: string | null;
  inputTruncated: boolean;
  output: string | null;
  outputSpans: AnsiSpan[];
  outputTruncated: boolean;
  result: string | null;
  resultTruncated: boolean;
  error: string | null;
}

export interface ResolvedReasoningFields {
  text: string;
  truncated: boolean;
}

interface TurnPresentationCacheSlot {
  withoutPending?: TurnWorkPresentation;
  withPending?: TurnWorkPresentation;
}

// Memoizes presentation per immutable Turn reference so streaming batches never re-segment frozen historical turns.
const turnPresentationCache = new WeakMap<Turn, TurnPresentationCacheSlot>();

// Computes whether any visible segment currently holds a running tool call, streaming reasoning, or active compaction.
function computeHasActiveRunningWork(
  segments: readonly TurnContentSegment[],
): boolean {
  return segments.some(
    (segment) =>
      (segment.kind === "activity_group" && segment.isRunning) ||
      (segment.kind === "tool_call" && segment.item.status === "running") ||
      (segment.kind === "reasoning" && segment.item.completedAt === null) ||
      (segment.kind === "compaction" &&
        (segment.item.status === "running" ||
          segment.item.status === "queued")),
  );
}

// Summarizes a turn's streaming content footprint so pinned timelines follow text, tool, reasoning, and compaction growth.
function computeTurnContentLength(turn: Turn): number {
  let total = turn.response.length + turn.items.length * 16;
  for (const item of turn.items) {
    if (item.kind === "assistant_text" || item.kind === "reasoning") {
      total += item.text.length;
    } else if (item.kind === "tool_call") {
      total +=
        item.title.length +
        (item.output?.length ?? 0) +
        (item.result?.length ?? 0) +
        (item.error?.length ?? 0);
    } else if (item.kind === "plan_update") {
      total += item.steps.length * 8;
    } else if (item.kind === "compaction") {
      total += (item.summary?.length ?? 0) + (item.error?.length ?? 0);
    } else if (item.kind === "user_steer") {
      total += item.prompt.length;
    }
  }
  return total;
}

// Overlays on-demand loaded tool-call detail onto a lightweight snapshot preview item.
export function resolveToolCallDetailOverlay(
  item: ToolCallTurnItem,
  detailEntry: TurnItemDetailEntry | null | undefined,
): ResolvedToolCallFields {
  const loaded =
    detailEntry?.status === "loaded" &&
    detailEntry.detail?.kind === "tool_call" &&
    detailEntry.detail.itemId === item.id
      ? detailEntry.detail
      : null;
  return {
    input: loaded ? loaded.input : item.input,
    inputTruncated: loaded ? loaded.inputTruncated : item.inputTruncated,
    output: loaded ? loaded.output : item.output,
    outputSpans: loaded ? loaded.outputSpans : item.outputSpans,
    outputTruncated: loaded ? loaded.outputTruncated : item.outputTruncated,
    result: loaded ? loaded.result : item.result,
    resultTruncated: loaded ? loaded.resultTruncated : item.resultTruncated,
    error: loaded ? loaded.error : item.error,
  };
}

// Overlays on-demand loaded reasoning detail onto a lightweight snapshot preview item.
export function resolveReasoningDetailOverlay(
  item: ReasoningTurnItem,
  detailEntry: TurnItemDetailEntry | null | undefined,
): ResolvedReasoningFields {
  const loaded =
    detailEntry?.status === "loaded" &&
    detailEntry.detail?.kind === "reasoning" &&
    detailEntry.detail.itemId === item.id
      ? detailEntry.detail
      : null;
  return {
    text: loaded ? loaded.text : item.text,
    truncated: loaded ? loaded.truncated : item.truncated,
  };
}

// Builds the stable per-thread disclosure key for one expandable tool call item.
export function toolDisclosureKey(turnId: string, itemId: string): string {
  return `${turnId}:tool:${itemId}`;
}

// Builds the stable per-thread disclosure key for one expandable plan update item.
export function planDisclosureKey(turnId: string, itemId: string): string {
  return `${turnId}:plan:${itemId}`;
}

// Builds the stable per-thread disclosure key for one expandable reasoning item.
export function reasoningDisclosureKey(turnId: string, itemId: string): string {
  return `${turnId}:reasoning:${itemId}`;
}

// Builds the stable search-target identifier for a turn-level failure card.
export function failureTargetId(turnId: string): string {
  return `${turnId}:failure`;
}

// Checks whether a TurnItem is an intermediate work item eligible for activity grouping.
function isWorkTurnItem(item: TurnItem): item is WorkTurnItem {
  return (
    item.kind === "reasoning" ||
    item.kind === "tool_call" ||
    item.kind === "plan_update"
  );
}

// Checks whether a single work item is currently running or still streaming.
export function isWorkItemRunning(item: WorkTurnItem): boolean {
  if (item.kind === "tool_call") {
    return item.status === "running";
  }
  if (item.kind === "reasoning") {
    return item.completedAt === null;
  }
  return false;
}

// Creates a zero-initialized count map for all seven ToolKind values.
function createEmptyToolCounts(): Record<ToolKind, number> {
  return {
    command: 0,
    file_read: 0,
    file_change: 0,
    search: 0,
    web: 0,
    mcp: 0,
    other: 0,
  };
}

// Aggregates tool counts by ToolKind, reasoning/plan counts, running state, and the latest active ticker item.
export function summarizeWorkItems(
  items: readonly WorkTurnItem[],
): WorkItemSummary {
  const counts = createEmptyToolCounts();
  let reasoningCount = 0;
  let planUpdateCount = 0;
  let isRunning = false;
  let latestRunning: WorkTurnItem | null = null;

  for (const item of items) {
    if (item.kind === "tool_call") {
      counts[item.toolKind] += 1;
    } else if (item.kind === "reasoning") {
      reasoningCount += 1;
    } else {
      planUpdateCount += 1;
    }

    if (isWorkItemRunning(item)) {
      isRunning = true;
      latestRunning = item;
    }
  }

  return {
    counts,
    reasoningCount,
    planUpdateCount,
    totalCount: items.length,
    isRunning,
    latestActiveItem: latestRunning ?? items[items.length - 1] ?? null,
  };
}

// Converts a consecutive run of work items into either a single item segment or an activity group (>= 2 items).
function flushWorkRun(
  turnId: string,
  run: WorkTurnItem[],
  segments: TurnContentSegment[],
): void {
  if (run.length === 0) return;
  if (run.length === 1) {
    const only = run[0];
    if (!only) return;
    if (only.kind === "tool_call") {
      segments.push({ kind: "tool_call", id: only.id, item: only });
    } else if (only.kind === "reasoning") {
      segments.push({ kind: "reasoning", id: only.id, item: only });
    } else {
      segments.push({ kind: "plan_update", id: only.id, item: only });
    }
    return;
  }

  const summary = summarizeWorkItems(run);
  const firstId = run[0]?.id ?? String(segments.length);
  segments.push({
    kind: "activity_group",
    id: `${turnId}:group:${firstId}`,
    items: [...run],
    isRunning: summary.isRunning,
    latestActiveItem: summary.latestActiveItem,
    summary,
  });
}

// Returns true when a raw subagent wrapper tool call duplicates a `subagent_summary` row on the same turn.
function isRedundantSubagentWrapperToolCall(
  item: TurnItem,
  hasSubagentSummary: boolean,
): boolean {
  if (!hasSubagentSummary || item.kind !== "tool_call") return false;
  if (item.toolKind !== "other") return false;
  const normalized = item.toolName.trim().toLowerCase();
  return (
    normalized === "agent" || normalized === "task" || normalized === "subagent"
  );
}

// Segments ordered TurnItems into assistant prose, single work rows, and consecutive activity groups.
function segmentItems(
  turnId: string,
  items: readonly TurnItem[],
  options: BuildTurnWorkOptions,
  hasSubagentSummary = items.some((entry) => entry.kind === "subagent_summary"),
): TurnContentSegment[] {
  const segments: TurnContentSegment[] = [];
  let pendingWork: WorkTurnItem[] = [];

  for (const item of items) {
    if (isRedundantSubagentWrapperToolCall(item, hasSubagentSummary)) {
      continue;
    }
    if (item.kind === "failure") {
      // Turn-level failures render in the dedicated TurnFailureCard and also split adjacent work runs.
      flushWorkRun(turnId, pendingWork, segments);
      pendingWork = [];
      continue;
    }

    if (
      item.kind === "compaction" ||
      item.kind === "handoff" ||
      item.kind === "fork_notice" ||
      item.kind === "subagent_summary" ||
      item.kind === "permission_rule_audit" ||
      item.kind === "user_steer"
    ) {
      flushWorkRun(turnId, pendingWork, segments);
      pendingWork = [];
      if (item.kind === "compaction") {
        segments.push({ kind: "compaction", id: item.id, item });
      } else if (item.kind === "handoff") {
        segments.push({ kind: "handoff", id: item.id, item });
      } else if (item.kind === "fork_notice") {
        segments.push({ kind: "fork_notice", id: item.id, item });
      } else if (item.kind === "subagent_summary") {
        segments.push({ kind: "subagent_summary", id: item.id, item });
      } else if (item.kind === "permission_rule_audit") {
        segments.push({ kind: "permission_rule_audit", id: item.id, item });
      } else {
        segments.push({ kind: "user_steer", id: item.id, item });
      }
      continue;
    }

    if (item.kind === "assistant_text") {
      if (item.text.length === 0) continue;
      flushWorkRun(turnId, pendingWork, segments);
      pendingWork = [];
      segments.push({
        kind: "assistant_text",
        id: item.id,
        text: item.text,
      });
      continue;
    }

    if (isWorkTurnItem(item)) {
      // When a pending approval/question is active on this turn, split settled work from the running item awaiting input.
      if (
        options.hasPendingInteraction &&
        pendingWork.length > 0 &&
        isWorkItemRunning(item) &&
        pendingWork.every((entry) => !isWorkItemRunning(entry))
      ) {
        flushWorkRun(turnId, pendingWork, segments);
        pendingWork = [];
      }
      pendingWork.push(item);
    }
  }

  flushWorkRun(turnId, pendingWork, segments);
  return segments;
}

// Counts total underlying work items inside a list of segmented turn blocks.
function countWorkItemsInSegments(
  segments: readonly TurnContentSegment[],
): number {
  let total = 0;
  for (const segment of segments) {
    if (segment.kind === "activity_group") {
      total += segment.items.length;
    } else if (
      segment.kind !== "assistant_text" &&
      segment.kind !== "compaction" &&
      segment.kind !== "handoff" &&
      segment.kind !== "fork_notice" &&
      segment.kind !== "subagent_summary" &&
      segment.kind !== "permission_rule_audit" &&
      segment.kind !== "user_steer"
    ) {
      total += 1;
    }
  }
  return total;
}

// Builds and memoizes the two-level work presentation for one turn, folding pre-final work on completed turns only.
export function buildTurnWorkPresentation(
  turn: Turn,
  options: BuildTurnWorkOptions = {},
): TurnWorkPresentation {
  const hasPending = Boolean(options.hasPendingInteraction);
  let slot = turnPresentationCache.get(turn);
  const cached = hasPending ? slot?.withPending : slot?.withoutPending;
  if (cached) {
    return cached;
  }

  const computed = computeTurnWorkPresentation(turn, {
    hasPendingInteraction: hasPending,
  });
  if (!slot) {
    slot = {};
    turnPresentationCache.set(turn, slot);
  }
  if (hasPending) {
    slot.withPending = computed;
  } else {
    slot.withoutPending = computed;
  }
  return computed;
}

// Computes an uncached TurnWorkPresentation including running-work and content-length metadata.
function computeTurnWorkPresentation(
  turn: Turn,
  options: BuildTurnWorkOptions,
): TurnWorkPresentation {
  const contentLength = computeTurnContentLength(turn);
  if (turn.items.length === 0) {
    return {
      workFold: null,
      segments: [],
      hasActiveRunningWork: false,
      contentLength,
    };
  }

  const hasSubagentSummary = turn.items.some(
    (entry) => entry.kind === "subagent_summary",
  );
  // Completed turns fold all pre-final-answer work behind a single "Worked for Xs >" disclosure row.
  if (turn.status === "completed") {
    let lastTextIndex = -1;
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      const candidate = turn.items[i];
      if (candidate?.kind === "assistant_text" && candidate.text.length > 0) {
        lastTextIndex = i;
        break;
      }
    }

    if (lastTextIndex > 0) {
      const preFinalItems = turn.items.slice(0, lastTextIndex);
      const finalAndAfterItems = turn.items.slice(lastTextIndex);
      const preFinalSegments = segmentItems(
        turn.id,
        preFinalItems,
        {},
        hasSubagentSummary,
      );
      const workItemCount = countWorkItemsInSegments(preFinalSegments);

      if (workItemCount > 0) {
        const durationMs = Math.max(
          0,
          (turn.completedAt ?? turn.startedAt) - turn.startedAt,
        );
        const finalSegments = segmentItems(
          turn.id,
          finalAndAfterItems,
          {},
          hasSubagentSummary,
        );
        return {
          workFold: {
            id: `${turn.id}:work-fold`,
            durationMs,
            workItemCount,
            segments: preFinalSegments,
          },
          segments: finalSegments,
          hasActiveRunningWork: computeHasActiveRunningWork(finalSegments),
          contentLength,
        };
      }
    }
  }

  const segments = segmentItems(turn.id, turn.items, options);
  return {
    workFold: null,
    segments,
    hasActiveRunningWork: computeHasActiveRunningWork(segments),
    contentLength,
  };
}

// Splits an elapsed work interval into rounded minutes and seconds with a 1-second floor for completed work.
export function formatWorkDurationParts(
  startedAt: number,
  completedAt: number | null,
): { minutes: number; seconds: number } {
  const rawMs = completedAt !== null ? Math.max(0, completedAt - startedAt) : 0;
  const totalSeconds = Math.max(1, Math.round(rawMs / 1000));
  return {
    minutes: Math.floor(totalSeconds / 60),
    seconds: totalSeconds % 60,
  };
}

// Attempts to parse a JSON object from a tool's structured input string for concise summary extraction.
export function tryParseInputRecord(
  input: string | null,
): Record<string, unknown> | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON or truncated input falls back to title cleanly.
  }
  return null;
}

// Returns the first trimmed non-empty line of a candidate string.
export function firstNonEmptyLine(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

export interface ToolFileChangeEntry {
  path: string;
  action?: string;
}

export interface ToolKeyValueEntry {
  key: string;
  value: string;
}

export interface NonCommandDetailSummary {
  fileChanges: ToolFileChangeEntry[];
  keyValues: ToolKeyValueEntry[];
}

// Extracts per-kind file-change paths or concise scalar key-value pairs from a tool's JSON input payload.
export function extractNonCommandDetailSummary(
  toolKind: ToolKind,
  input: string | null,
): NonCommandDetailSummary {
  if (!input) return { fileChanges: [], keyValues: [] };
  const trimmed = input.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { fileChanges: [], keyValues: [] };
  }

  const fileChanges: ToolFileChangeEntry[] = [];
  if (toolKind === "file_change") {
    const list = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as Record<string, unknown>).changes)
        ? ((parsed as Record<string, unknown>).changes as unknown[])
        : null;
    if (list) {
      for (const entry of list) {
        if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          const path = firstInputString(rec, ["path", "file_path", "filePath"]);
          const action = firstInputString(rec, ["kind", "type", "action"]);
          if (path) {
            fileChanges.push(action ? { path, action } : { path });
          }
        }
      }
    } else if (parsed && typeof parsed === "object") {
      const path = firstInputString(parsed as Record<string, unknown>, [
        "file_path",
        "filePath",
        "path",
        "target_file",
      ]);
      if (path) {
        fileChanges.push({ path });
      }
    }
  }

  const keyValues: ToolKeyValueEntry[] = [];
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [key, val] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (keyValues.length >= 8) break;
      if (
        typeof val === "string" &&
        val.trim().length > 0 &&
        val.length <= 200 &&
        !val.includes("\n")
      ) {
        keyValues.push({ key, value: val.trim() });
      } else if (typeof val === "number" || typeof val === "boolean") {
        keyValues.push({ key, value: String(val) });
      }
    }
  }

  return { fileChanges, keyValues };
}

// Extracts the first non-empty string field from a parsed JSON tool input record.
export function firstInputString(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const line = firstNonEmptyLine(value);
      if (line) return line;
    }
  }
  return null;
}

// Derives the primary single-line summary for a tool row, prioritizing commands, paths, patterns, and URLs.
export function deriveToolDisplaySummary(item: ToolCallTurnItem): string {
  const inputRecord = tryParseInputRecord(item.input);

  if (item.toolKind === "command") {
    return (
      firstNonEmptyLine(item.command) ??
      firstInputString(inputRecord, ["command", "cmd"]) ??
      firstNonEmptyLine(item.title) ??
      item.toolName
    );
  }

  if (item.toolKind === "file_read" || item.toolKind === "file_change") {
    return (
      firstInputString(inputRecord, [
        "file_path",
        "filePath",
        "path",
        "target_file",
        "notebook_path",
      ]) ??
      firstNonEmptyLine(item.title) ??
      item.toolName
    );
  }

  if (item.toolKind === "search") {
    return (
      firstInputString(inputRecord, ["pattern", "query", "glob", "path"]) ??
      firstNonEmptyLine(item.title) ??
      item.toolName
    );
  }

  if (item.toolKind === "web") {
    return (
      firstInputString(inputRecord, ["url", "query"]) ??
      firstNonEmptyLine(item.title) ??
      item.toolName
    );
  }

  return (
    firstNonEmptyLine(item.title) ??
    firstInputString(inputRecord, ["path", "query", "url", "command"]) ??
    item.toolName
  );
}

// Extracts the latest non-empty trimmed line and its stable line index for streaming reasoning tickers.
export function resolveStreamingReasoningSummary(
  text: string,
): { lineKey: string; text: string } | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]?.trim() ?? "";
    if (trimmed.length > 0) {
      return { lineKey: String(index), text: trimmed };
    }
  }
  return null;
}
