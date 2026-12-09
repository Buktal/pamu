/**
 * Pure presentation, highlight segmentation, grouping, and keyboard navigation helpers
 * for the workspace/global thread search dialog.
 */
import type { ThreadSearchHit } from "@pamu/contracts";

export type ThreadSearchScope = "current" | "all";

export interface HighlightSegment {
  start: number;
  text: string;
  matched: boolean;
}

export interface GroupedThreadSearchHits {
  titleHits: ThreadSearchHit[];
  messageHits: ThreadSearchHit[];
  flatHits: ThreadSearchHit[];
}

// Defaults to the active workspace when one is selected, falling back to all workspaces otherwise.
export function resolveDefaultSearchScope(
  activeWorkspaceId: string | null,
): ThreadSearchScope {
  return activeWorkspaceId !== null ? "current" : "all";
}

// Builds stable React key strings for search hits across title and turn match kinds.
export function searchHitKey(hit: ThreadSearchHit): string {
  return `${hit.kind}:${hit.threadId}:${hit.turnId ?? "title"}`;
}

// Groups search hits into title matches followed by message matches while preserving one linear keyboard order.
export function groupSearchHits(
  hits: readonly ThreadSearchHit[],
): GroupedThreadSearchHits {
  const titleHits: ThreadSearchHit[] = [];
  const messageHits: ThreadSearchHit[] = [];
  for (const hit of hits) {
    if (hit.kind === "title") {
      titleHits.push(hit);
    } else {
      messageHits.push(hit);
    }
  }
  return {
    titleHits,
    messageHits,
    flatHits: [...titleHits, ...messageHits],
  };
}

// Steps the highlighted dialog selection index with wrap-around for ArrowUp/ArrowDown navigation.
export function stepSearchSelectionIndex(
  current: number,
  count: number,
  delta: 1 | -1,
): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) {
    return delta === 1 ? 0 : count - 1;
  }
  return (current + delta + count) % count;
}

// Escapes regex metacharacters so arbitrary user punctuation never throws in highlight matching.
function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Splits text into alternating unmatched/matched segments for safe React <mark> rendering.
export function buildSearchHighlightSegments(
  text: string,
  query: string,
): HighlightSegment[] {
  const trimmed = query.trim();
  if (!text || !trimmed) {
    return text ? [{ start: 0, text, matched: false }] : [];
  }

  // Prefer matching the full trimmed phrase before shorter individual whitespace tokens.
  const rawTerms = [trimmed, ...trimmed.split(/\s+/).filter(Boolean)];
  const uniqueTerms = Array.from(
    new Set(rawTerms.map((term) => term.toLowerCase())),
  )
    .map(
      (lower) => rawTerms.find((term) => term.toLowerCase() === lower) ?? lower,
    )
    .sort((a, b) => b.length - a.length);

  const pattern = uniqueTerms.map(escapeRegExp).join("|");
  if (!pattern) return [{ start: 0, text, matched: false }];

  const regex = new RegExp(pattern, "gi");
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0;
    const matchedText = match[0];
    if (!matchedText) continue;
    if (start > cursor) {
      segments.push({
        start: cursor,
        text: text.slice(cursor, start),
        matched: false,
      });
    }
    segments.push({ start, text: matchedText, matched: true });
    cursor = start + matchedText.length;
  }
  if (cursor < text.length) {
    segments.push({ start: cursor, text: text.slice(cursor), matched: false });
  }
  return segments.length > 0 ? segments : [{ start: 0, text, matched: false }];
}
