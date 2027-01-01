/**
 * Projects persisted turns into per-turn virtualized timeline rows, partitions frozen history
 * from the active streaming tail, and provides case-insensitive in-thread search across unmounted rows.
 */

import type { Turn, TurnStatus } from "@pamu/contracts";
import { isTurnStatusActive } from "@/agent/projection";
import {
  findNormalizedSpans,
  normalizeSearchNeedle,
} from "@/components/markdown";
import {
  isLatestFailedTurn,
  resolveTurnFailure,
} from "@/features/threads/failure";
import {
  buildTurnWorkPresentation,
  deriveToolDisplaySummary,
  failureTargetId,
  type ToolCallTurnItem,
  type TurnContentSegment,
  type TurnWorkPresentation,
  toolDisclosureKey,
} from "@/features/threads/turn/turnWorkModel";
import { projectAssistantCodeComments } from "@/lib/code-comments";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";

export interface TimelineRow {
  key: string;
  turnId: string;
  turn: Turn;
  showUserRow: boolean;
  hasPendingInteraction: boolean;
  presentation: TurnWorkPresentation;
  status: TurnStatus;
  canRetry: boolean;
  isLatestStandardTurn: boolean;
}

export type TimelineSearchTargetKind =
  | "user_prompt"
  | "user_steer"
  | "assistant_text"
  | "tool_call"
  | "failure_summary";

export type SearchTargetHighlight = "none" | "match" | "active";

export interface TimelineSearchMatch {
  matchIndex: number;
  rowIndex: number;
  rowKey: string;
  targetKind: TimelineSearchTargetKind;
  targetId: string | null;
  expandKeys: readonly string[];
  start: number;
  end: number;
}

export interface TextHighlightSegment {
  start: number;
  text: string;
  highlighted: boolean;
  active: boolean;
}

export interface LiveTailRowEntry {
  row: TimelineRow;
  rowIndex: number;
}

export interface TimelinePartition {
  frozenRows: TimelineRow[];
  liveTailRows: LiveTailRowEntry[];
}

// Returns the stable DOM search target identifier for one turn's user prompt bubble.
export function userPromptTargetId(turnId: string): string {
  return `${turnId}:user`;
}

// Returns whether a turn is a synthetic fork-notice-only record carrying no user prompt or attachments.
export function isSyntheticForkNoticeTurn(turn: Turn): boolean {
  return (
    turn.prompt.length === 0 &&
    (turn.attachments?.length ?? 0) === 0 &&
    (turn.references?.length ?? 0) === 0 &&
    turn.items.length > 0 &&
    turn.items.every((item) => item.kind === "fork_notice")
  );
}

interface CachedTimelineRowEntry {
  hasPendingInteraction: boolean;
  canRetry: boolean;
  isLatestStandardTurn: boolean;
  row: TimelineRow;
}

// Memoizes projected TimelineRow objects per immutable Turn reference to preserve row identity across unrelated updates.
const timelineRowCache = new WeakMap<Turn, CachedTimelineRowEntry>();

// Projects one Turn into a cached TimelineRow, reusing presentation when only retry/latest eligibility changes.
export function buildSingleTimelineRow(
  turn: Turn,
  hasPendingInteraction: boolean,
  canRetry: boolean,
  isLatestStandardTurn = false,
): TimelineRow {
  const cached = timelineRowCache.get(turn);
  if (
    cached &&
    cached.hasPendingInteraction === hasPendingInteraction &&
    cached.canRetry === canRetry &&
    cached.isLatestStandardTurn === isLatestStandardTurn
  ) {
    return cached.row;
  }
  const presentation =
    cached && cached.hasPendingInteraction === hasPendingInteraction
      ? cached.row.presentation
      : buildTurnWorkPresentation(turn, {
          hasPendingInteraction,
        });
  const row: TimelineRow = {
    key: turn.id,
    turnId: turn.id,
    turn,
    showUserRow: turn.kind !== "compaction" && !isSyntheticForkNoticeTurn(turn),
    hasPendingInteraction,
    presentation,
    status: turn.status,
    canRetry,
    isLatestStandardTurn,
  };
  timelineRowCache.set(turn, {
    hasPendingInteraction,
    canRetry,
    isLatestStandardTurn,
    row,
  });
  return row;
}

// Projects each Turn into one stable-keyed per-turn virtual row, hiding user bubbles for compaction and fork-notice turns.
export function buildTimelineRows(
  turns: readonly Turn[],
  pendingInteractionTurnId: string | null = null,
  hasNewerHistory = false,
): TimelineRow[] {
  let latestStandardTurnId: string | null = null;
  if (!hasNewerHistory) {
    for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
      const candidate = turns[idx];
      if (candidate?.kind === "standard") {
        latestStandardTurnId = candidate.id;
        break;
      }
    }
  }
  return turns.map((turn) =>
    buildSingleTimelineRow(
      turn,
      pendingInteractionTurnId === turn.id,
      isLatestFailedTurn(turns, turn.id),
      turn.id === latestStandardTurnId,
    ),
  );
}

// Splits frozen historical turns (virtualized) from trailing active/queued turns (normal flow outside virtualizer).
export function partitionTimelineRows(
  rows: readonly TimelineRow[],
): TimelinePartition {
  let splitIndex = rows.length;
  while (splitIndex > 0 && isTurnStatusActive(rows[splitIndex - 1].status)) {
    splitIndex -= 1;
  }

  if (splitIndex === rows.length) {
    return { frozenRows: [...rows], liveTailRows: [] };
  }

  return {
    frozenRows: rows.slice(0, splitIndex),
    liveTailRows: rows.slice(splitIndex).map((row, offset) => ({
      row,
      rowIndex: splitIndex + offset,
    })),
  };
}

interface SearchableField {
  targetKind: TimelineSearchTargetKind;
  targetId: string | null;
  expandKeys: readonly string[];
  lowerText: string;
}

interface RowRelativeSearchMatch {
  targetKind: TimelineSearchTargetKind;
  targetId: string | null;
  expandKeys: readonly string[];
  start: number;
  end: number;
}

interface TurnSearchCacheEntry {
  presentation: TurnWorkPresentation;
  showUserRow: boolean;
  turnId: string;
  fields: readonly SearchableField[];
  lastNeedle: string | null;
  lastMatches: readonly RowRelativeSearchMatch[];
}

// Memoizes query-independent searchable fields and most-recent needle matches per immutable Turn reference.
const turnSearchCache = new WeakMap<Turn, TurnSearchCacheEntry>();

// Appends one non-empty pre-lowercased searchable field with its target metadata.
function appendSearchableField(
  fields: SearchableField[],
  text: string | null | undefined,
  targetKind: TimelineSearchTargetKind,
  targetId: string | null,
  expandKeys: readonly string[],
): void {
  if (!text || text.length === 0) return;
  fields.push({
    targetKind,
    targetId,
    expandKeys,
    lowerText: text.toLowerCase(),
  });
}

// Extracts one tool call's deduplicated title, command, and error summary while excluding 64 KiB output and raw payloads.
function extractToolCallFields(
  fields: SearchableField[],
  turnId: string,
  item: ToolCallTurnItem,
  ancestors: readonly string[],
): void {
  const summary = deriveToolDisplaySummary(item);
  const seenFields = new Set<string>();

  const pushCandidate = (
    value: string | null | undefined,
    needsToolExpand: boolean,
  ) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    const lowerText = trimmed.toLowerCase();
    if (seenFields.has(lowerText)) return;
    seenFields.add(lowerText);
    fields.push({
      targetKind: "tool_call",
      targetId: item.id,
      expandKeys: needsToolExpand
        ? [...ancestors, toolDisclosureKey(turnId, item.id)]
        : ancestors,
      lowerText,
    });
  };

  pushCandidate(summary, false);
  pushCandidate(item.title, false);
  pushCandidate(item.command, true);
  pushCandidate(item.error, true);
}

// Walks segmented turn content in visual order, extracting searchable fields with disclosure ancestry.
function extractSegmentFields(
  fields: SearchableField[],
  turnId: string,
  segments: readonly TurnContentSegment[],
  ancestors: readonly string[],
): void {
  for (const segment of segments) {
    if (segment.kind === "assistant_text") {
      appendSearchableField(
        fields,
        projectAssistantCodeComments(segment.text, { streaming: false })
          .visibleText,
        "assistant_text",
        segment.id,
        ancestors,
      );
      continue;
    }
    if (segment.kind === "user_steer") {
      appendSearchableField(
        fields,
        parsePromptSelectionQuotes(segment.item.prompt).visiblePrompt,
        "user_steer",
        segment.item.id,
        ancestors,
      );
      continue;
    }
    if (segment.kind === "tool_call") {
      extractToolCallFields(fields, turnId, segment.item, ancestors);
      continue;
    }
    if (segment.kind === "activity_group") {
      const groupAncestors = [...ancestors, segment.id];
      for (const item of segment.items) {
        if (item.kind === "tool_call") {
          extractToolCallFields(fields, turnId, item, groupAncestors);
        }
      }
    }
  }
}

// Extracts all query-independent searchable fields for one timeline row in visual order.
function extractRowSearchableFields(row: TimelineRow): SearchableField[] {
  const fields: SearchableField[] = [];
  if (row.showUserRow) {
    appendSearchableField(
      fields,
      parsePromptSelectionQuotes(row.turn.prompt).visiblePrompt,
      "user_prompt",
      userPromptTargetId(row.turnId),
      [],
    );
  }

  const { presentation } = row;
  if (presentation.workFold) {
    extractSegmentFields(fields, row.turnId, presentation.workFold.segments, [
      presentation.workFold.id,
    ]);
  }
  extractSegmentFields(fields, row.turnId, presentation.segments, []);

  if (row.turn.status === "failed") {
    const failure = resolveTurnFailure(row.turn);
    if (failure?.summary) {
      appendSearchableField(
        fields,
        failure.summary,
        "failure_summary",
        failureTargetId(row.turnId),
        [],
      );
    }
  }
  return fields;
}

// Returns the cached search entry for a row or extracts and caches searchable fields on first access or invalidation.
function getOrBuildTurnSearchCacheEntry(
  row: TimelineRow,
): TurnSearchCacheEntry {
  const cached = turnSearchCache.get(row.turn);
  if (
    cached &&
    cached.presentation === row.presentation &&
    cached.showUserRow === row.showUserRow &&
    cached.turnId === row.turnId
  ) {
    return cached;
  }

  const entry: TurnSearchCacheEntry = {
    presentation: row.presentation,
    showUserRow: row.showUserRow,
    turnId: row.turnId,
    fields: extractRowSearchableFields(row),
    lastNeedle: null,
    lastMatches: [],
  };
  turnSearchCache.set(row.turn, entry);
  return entry;
}

// Returns cached row-relative matches for needle or scans the entry's cached pre-lowercased fields.
function resolveRowRelativeMatches(
  entry: TurnSearchCacheEntry,
  needle: string,
): readonly RowRelativeSearchMatch[] {
  if (entry.lastNeedle === needle) {
    return entry.lastMatches;
  }

  const rowMatches: RowRelativeSearchMatch[] = [];
  for (const field of entry.fields) {
    const spans = findNormalizedSpans(field.lowerText, needle);
    for (const span of spans) {
      rowMatches.push({
        targetKind: field.targetKind,
        targetId: field.targetId,
        expandKeys: field.expandKeys,
        start: span.start,
        end: span.end,
      });
    }
  }
  entry.lastNeedle = needle;
  entry.lastMatches = rowMatches;
  return rowMatches;
}

// Scans all timeline rows (prompts, raw Markdown, tool title/command/error, and failure summary), including unmounted rows.
export function findTimelineMatches(
  rows: readonly TimelineRow[],
  rawQuery: string,
): TimelineSearchMatch[] {
  const needle = normalizeSearchNeedle(rawQuery);
  if (needle.length === 0) return [];

  const matches: TimelineSearchMatch[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) continue;
    const entry = getOrBuildTurnSearchCacheEntry(row);
    const rowMatches = resolveRowRelativeMatches(entry, needle);
    for (const match of rowMatches) {
      matches.push({
        matchIndex: matches.length,
        rowIndex,
        rowKey: row.key,
        targetKind: match.targetKind,
        targetId: match.targetId,
        expandKeys: match.expandKeys,
        start: match.start,
        end: match.end,
      });
    }
  }
  return matches;
}

// Advances or rewinds the active search match index with wrap-around across all matches.
export function stepSearchMatchIndex(
  currentIndex: number,
  total: number,
  direction: 1 | -1,
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return direction > 0 ? 0 : total - 1;
  }
  return (currentIndex + direction + total) % total;
}

// Resolves the per-turn virtual row index for an anchored turn ID, or -1 if unloaded.
export function resolveAnchoredTimelineRowIndex(
  rows: readonly TimelineRow[],
  anchoredTurnId: string,
): number {
  return rows.findIndex((row) => row.turnId === anchoredTurnId);
}

// Splits one row's text into plain and highlighted segments for deterministic semantic-token rendering.
export function splitTextByMatches(
  text: string,
  rowMatches: readonly TimelineSearchMatch[],
  activeMatchIndex: number,
): TextHighlightSegment[] {
  if (rowMatches.length === 0) {
    return [{ start: 0, text, highlighted: false, active: false }];
  }

  const segments: TextHighlightSegment[] = [];
  let cursor = 0;
  for (const match of rowMatches) {
    if (match.start < cursor) continue;
    if (match.start > cursor) {
      segments.push({
        start: cursor,
        text: text.slice(cursor, match.start),
        highlighted: false,
        active: false,
      });
    }
    segments.push({
      start: match.start,
      text: text.slice(match.start, match.end),
      highlighted: true,
      active: match.matchIndex === activeMatchIndex,
    });
    cursor = match.end;
  }
  if (cursor < text.length) {
    segments.push({
      start: cursor,
      text: text.slice(cursor),
      highlighted: false,
      active: false,
    });
  }
  return segments;
}

// Resolves the visual search-highlight state for a specific item or failure card target ID inside a row.
export function resolveSearchTargetHighlight(
  matches: readonly TimelineSearchMatch[] | undefined,
  activeMatchIndex: number | undefined,
  targetId: string,
): SearchTargetHighlight {
  if (!matches || matches.length === 0) return "none";
  let matched = false;
  for (const match of matches) {
    if (match.targetId !== targetId) continue;
    if (match.matchIndex === activeMatchIndex) return "active";
    matched = true;
  }
  return matched ? "match" : "none";
}
