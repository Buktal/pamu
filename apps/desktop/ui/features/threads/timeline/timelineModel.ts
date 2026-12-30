/**
 * Projects persisted turns into per-turn virtualized timeline rows, partitions frozen history
 * from the active streaming tail, and provides case-insensitive in-thread search across unmounted rows.
 */

import type { Turn, TurnStatus } from "@pamu/contracts";
import { isTurnStatusActive } from "@/agent/projection";
import {
  findCaseInsensitiveSpans,
  normalizeSearchNeedle,
} from "@/components/markdown";
import {
  isLatestFailedTurn,
  resolveTurnFailure,
} from "@/features/threads/turn/turnFailureModel";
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

export interface TimelineRow {
  key: string;
  turnId: string;
  turn: Turn;
  showUserRow: boolean;
  hasPendingInteraction: boolean;
  presentation: TurnWorkPresentation;
  status: TurnStatus;
  canRetry: boolean;
}

export type TimelineSearchTargetKind =
  "user_prompt" | "assistant_text" | "tool_call" | "failure_summary";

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
  row: TimelineRow;
}

const timelineRowCache = new WeakMap<Turn, CachedTimelineRowEntry>();

// Projects each Turn into one stable-keyed per-turn virtual row, hiding user bubbles for compaction and fork-notice turns.
export function buildTimelineRows(
  turns: readonly Turn[],
  pendingInteractionTurnId: string | null = null,
): TimelineRow[] {
  return turns.map((turn) => {
    const hasPendingInteraction = pendingInteractionTurnId === turn.id;
    const canRetry = isLatestFailedTurn(turns, turn.id);
    const cached = timelineRowCache.get(turn);
    if (
      cached &&
      cached.hasPendingInteraction === hasPendingInteraction &&
      cached.canRetry === canRetry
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
      showUserRow:
        turn.kind !== "compaction" && !isSyntheticForkNoticeTurn(turn),
      hasPendingInteraction,
      presentation,
      status: turn.status,
      canRetry,
    };
    timelineRowCache.set(turn, { hasPendingInteraction, canRetry, row });
    return row;
  });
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

interface ScanRowContext {
  matches: TimelineSearchMatch[];
  turnId: string;
  rowIndex: number;
  rowKey: string;
  needle: string;
}

// Appends all case-insensitive occurrences of needle in text to matches with the given target metadata.
function pushFieldMatches(
  ctx: ScanRowContext,
  text: string | null | undefined,
  targetKind: TimelineSearchTargetKind,
  targetId: string | null,
  expandKeys: readonly string[],
): void {
  if (!text || text.length === 0) return;
  const spans = findCaseInsensitiveSpans(text, ctx.needle);
  for (const span of spans) {
    ctx.matches.push({
      matchIndex: ctx.matches.length,
      rowIndex: ctx.rowIndex,
      rowKey: ctx.rowKey,
      targetKind,
      targetId,
      expandKeys,
      start: span.start,
      end: span.end,
    });
  }
}

// Scans one tool call's title, command, and error summary while explicitly excluding 64 KiB output and raw payloads.
function scanToolCallMatches(
  ctx: ScanRowContext,
  item: ToolCallTurnItem,
  ancestors: readonly string[],
): void {
  const summary = deriveToolDisplaySummary(item);
  const seenFields = new Set<string>();

  const scanCandidate = (
    value: string | null | undefined,
    needsToolExpand: boolean,
  ) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    const normalizedKey = trimmed.toLowerCase();
    if (seenFields.has(normalizedKey)) return;
    seenFields.add(normalizedKey);
    pushFieldMatches(
      ctx,
      trimmed,
      "tool_call",
      item.id,
      needsToolExpand
        ? [...ancestors, toolDisclosureKey(ctx.turnId, item.id)]
        : ancestors,
    );
  };

  scanCandidate(summary, false);
  scanCandidate(item.title, false);
  scanCandidate(item.command, true);
  scanCandidate(item.error, true);
}

// Walks segmented turn content in visual order, carrying work-fold and activity-group disclosure ancestry.
function scanSegmentsMatches(
  ctx: ScanRowContext,
  segments: readonly TurnContentSegment[],
  ancestors: readonly string[],
): void {
  for (const segment of segments) {
    if (segment.kind === "assistant_text") {
      pushFieldMatches(
        ctx,
        projectAssistantCodeComments(segment.text, { streaming: false })
          .visibleText,
        "assistant_text",
        segment.id,
        ancestors,
      );
      continue;
    }
    if (segment.kind === "tool_call") {
      scanToolCallMatches(ctx, segment.item, ancestors);
      continue;
    }
    if (segment.kind === "activity_group") {
      const groupAncestors = [...ancestors, segment.id];
      for (const item of segment.items) {
        if (item.kind === "tool_call") {
          scanToolCallMatches(ctx, item, groupAncestors);
        }
      }
    }
  }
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
    const ctx: ScanRowContext = {
      matches,
      turnId: row.turnId,
      rowIndex,
      rowKey: row.key,
      needle,
    };
    if (row.showUserRow) {
      pushFieldMatches(
        ctx,
        row.turn.prompt,
        "user_prompt",
        userPromptTargetId(row.turnId),
        [],
      );
    }

    const { presentation } = row;
    if (presentation.workFold) {
      scanSegmentsMatches(ctx, presentation.workFold.segments, [
        presentation.workFold.id,
      ]);
    }
    scanSegmentsMatches(ctx, presentation.segments, []);

    if (row.turn.status === "failed") {
      const failure = resolveTurnFailure(row.turn);
      if (failure?.summary) {
        pushFieldMatches(
          ctx,
          failure.summary,
          "failure_summary",
          failureTargetId(row.turnId),
          [],
        );
      }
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
