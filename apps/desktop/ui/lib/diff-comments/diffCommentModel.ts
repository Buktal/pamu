/**
 * Pure domain model, line-anchor catalog extraction, code-excerpt slicing, refresh reconciliation,
 * and `pamu-quote` serialization for inline diff review comments.
 */
import {
  MAX_SELECTION_QUOTE_CHARS,
  MAX_SELECTION_QUOTES_PER_TURN,
  MAX_SELECTION_QUOTES_TOTAL_CHARS,
  MAX_THREAD_DRAFTS,
} from "@pamu/contracts";
import type { FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";
import { normalizeRelativePath } from "@/lib/executionRoot";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import { createClientId } from "@/lib/utils";

/** Diff side on which an inline comment is anchored. */
export type DiffCommentSide = "additions" | "deletions";

/** Normalized inclusive 1-based line range on a single diff side. */
export interface DiffLineRange {
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
}

/** One pending inline review comment anchored to a diff file, side, and line range. */
export interface DiffLineComment {
  id: string;
  rootKey: string;
  filePath: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  codeExcerpt: string;
  body: string;
  outdated: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Input payload required to draft and store a new inline diff comment. */
export interface DiffLineCommentDraftInput {
  filePath: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  codeExcerpt: string;
  body: string;
}

/** Valid 1-based line numbers present on each side of a parsed diff. */
export interface DiffLineCatalog {
  additions: ReadonlySet<number>;
  deletions: ReadonlySet<number>;
}

/** Maximum character length of a single inline diff comment note. */
export const MAX_DIFF_COMMENT_BODY_CHARS = 2_000;

/** Maximum character length of the code excerpt attached to one diff comment. */
export const MAX_DIFF_COMMENT_EXCERPT_CHARS = 4_000;

/** Maximum pending diff comments allowed per workspace execution root (aligned with turn quote cap). */
export const MAX_DIFF_COMMENTS_PER_ROOT = MAX_SELECTION_QUOTES_PER_TURN;

/** Maximum execution roots retained in the in-memory diff comment LRU store. */
export const MAX_DIFF_COMMENT_ROOTS = MAX_THREAD_DRAFTS;

// Creates a stable client-side identifier for one pending inline diff comment.
export function createDiffCommentId(): string {
  return createClientId("diff-comment");
}

// Normalizes a `@pierre/diffs` selection range into an ordered inclusive 1-based `DiffLineRange`.
export function normalizeDiffLineRange(
  range: Pick<SelectedLineRange, "start" | "end" | "side" | "endSide">,
): DiffLineRange {
  const startLine = Math.max(1, Math.min(range.start, range.end));
  const endLine = Math.max(startLine, Math.max(range.start, range.end));
  const side: DiffCommentSide =
    range.endSide === "deletions" ||
    (range.endSide === undefined && range.side === "deletions")
      ? "deletions"
      : "additions";
  return { side, startLine, endLine };
}

// Formats a concise human-readable line-range label (`+L10` or `-L10-L15`) for diff comments.
export function formatDiffLineRangeLabel(
  side: DiffCommentSide,
  startLine: number,
  endLine: number,
): string {
  const prefix = side === "deletions" ? "-" : "+";
  return startLine === endLine
    ? `${prefix}L${startLine}`
    : `${prefix}L${startLine}-L${endLine}`;
}

// Strips trailing CR/LF line terminators from one raw diff line entry.
function trimTrailingNewline(line: string): string {
  return line.replace(/\r?\n$/, "");
}

// Builds a lookup map of 1-based line numbers to source text for both sides of a parsed diff list.
function buildDiffLineTextMaps(fileDiffs: readonly FileDiffMetadata[]): {
  additions: Map<number, string>;
  deletions: Map<number, string>;
} {
  const additions = new Map<number, string>();
  const deletions = new Map<number, string>();

  for (const fileDiff of fileDiffs) {
    for (const hunk of fileDiff.hunks) {
      let addLine = hunk.additionStart;
      let delLine = hunk.deletionStart;

      for (const block of hunk.hunkContent) {
        if (block.type === "context") {
          for (let i = 0; i < block.lines; i += 1) {
            const addText = fileDiff.additionLines[block.additionLineIndex + i];
            const delText = fileDiff.deletionLines[block.deletionLineIndex + i];
            additions.set(
              addLine + i,
              addText !== undefined ? trimTrailingNewline(addText) : "",
            );
            deletions.set(
              delLine + i,
              delText !== undefined ? trimTrailingNewline(delText) : "",
            );
          }
          addLine += block.lines;
          delLine += block.lines;
          continue;
        }

        for (let i = 0; i < block.deletions; i += 1) {
          const delText = fileDiff.deletionLines[block.deletionLineIndex + i];
          deletions.set(
            delLine + i,
            delText !== undefined ? trimTrailingNewline(delText) : "",
          );
        }
        delLine += block.deletions;

        for (let i = 0; i < block.additions; i += 1) {
          const addText = fileDiff.additionLines[block.additionLineIndex + i];
          additions.set(
            addLine + i,
            addText !== undefined ? trimTrailingNewline(addText) : "",
          );
        }
        addLine += block.additions;
      }
    }
  }

  return { additions, deletions };
}

// Extracts the sets of valid 1-based line numbers present on each side of a parsed diff.
export function extractDiffLineCatalog(
  fileDiffs: readonly FileDiffMetadata[],
): DiffLineCatalog {
  const maps = buildDiffLineTextMaps(fileDiffs);
  return {
    additions: new Set(maps.additions.keys()),
    deletions: new Set(maps.deletions.keys()),
  };
}

// Extracts a bounded code excerpt covering `[startLine..endLine]` on `side` from parsed diffs.
export function extractDiffCodeExcerpt(
  fileDiffs: readonly FileDiffMetadata[],
  side: DiffCommentSide,
  startLine: number,
  endLine: number,
  maxChars: number = MAX_DIFF_COMMENT_EXCERPT_CHARS,
): string {
  const maps = buildDiffLineTextMaps(fileDiffs);
  const sideMap = side === "deletions" ? maps.deletions : maps.additions;
  const lines: string[] = [];
  const low = Math.max(1, Math.min(startLine, endLine));
  const high = Math.max(low, Math.max(startLine, endLine));
  for (let line = low; line <= high; line += 1) {
    const content = sideMap.get(line);
    if (content !== undefined) {
      lines.push(content);
    }
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1))}…`;
}

// Returns whether every line in a comment's anchored range still exists in the refreshed diff catalog.
export function isDiffCommentAnchorValid(
  comment: Pick<DiffLineComment, "side" | "startLine" | "endLine">,
  catalog: DiffLineCatalog,
): boolean {
  const validSet =
    comment.side === "deletions" ? catalog.deletions : catalog.additions;
  for (let line = comment.startLine; line <= comment.endLine; line += 1) {
    if (!validSet.has(line)) return false;
  }
  return true;
}

// Re-validates pending comments for `filePath` against a refreshed diff catalog, marking missing anchors outdated.
export function reconcileDiffCommentsWithCatalog(
  comments: readonly DiffLineComment[],
  filePath: string,
  catalog: DiffLineCatalog,
): { comments: DiffLineComment[]; changed: boolean } {
  const normalizedTarget = normalizeRelativePath(filePath);
  let changed = false;
  const next = comments.map((comment) => {
    if (normalizeRelativePath(comment.filePath) !== normalizedTarget) {
      return comment;
    }
    const nextOutdated = !isDiffCommentAnchorValid(comment, catalog);
    if (nextOutdated === comment.outdated) {
      return comment;
    }
    changed = true;
    return { ...comment, outdated: nextOutdated };
  });
  return { comments: changed ? next : [...comments], changed };
}

// Formats a single diff comment as a bounded `SelectionQuoteItem` for `pamu-quote` serialization.
export function diffCommentToSelectionQuote(
  comment: DiffLineComment,
): SelectionQuoteItem {
  const rangeLabel = formatDiffLineRangeLabel(
    comment.side,
    comment.startLine,
    comment.endLine,
  );
  const outdatedPrefix = comment.outdated ? "[outdated] " : "";
  const header = `${outdatedPrefix}${comment.filePath}:${rangeLabel}`;
  const note = comment.body.trim();
  const excerpt = comment.codeExcerpt.trim();

  let text = excerpt
    ? `${header}\n\`\`\`\n${excerpt}\n\`\`\`\n${note}`
    : `${header}\n${note}`;

  if (text.length > MAX_SELECTION_QUOTE_CHARS) {
    const budgetForExcerpt =
      MAX_SELECTION_QUOTE_CHARS - header.length - note.length - 16;
    if (excerpt && budgetForExcerpt > 32) {
      const trimmedExcerpt = `${excerpt.slice(0, budgetForExcerpt - 1)}…`;
      text = `${header}\n\`\`\`\n${trimmedExcerpt}\n\`\`\`\n${note}`;
    } else {
      text = `${header}\n${note}`.slice(0, MAX_SELECTION_QUOTE_CHARS);
    }
  }

  return {
    id: comment.id,
    sourceKind: "diff",
    path: comment.filePath,
    text,
    diffComment: {
      side: comment.side,
      startLine: comment.startLine,
      endLine: comment.endLine,
      comment: note.slice(0, MAX_DIFF_COMMENT_BODY_CHARS),
      ...(comment.outdated ? { outdated: true } : {}),
    },
  };
}

// Computes the total serialized quote characters across a batch of diff comments.
export function totalDiffCommentsQuoteChars(
  comments: readonly DiffLineComment[],
): number {
  let total = 0;
  for (const comment of comments) {
    total += diffCommentToSelectionQuote(comment).text.length;
  }
  return total;
}

// Converts pending diff comments into bounded `SelectionQuoteItem[]` and a concise visible review prompt.
export function buildDiffReviewSubmissionPayload(
  comments: readonly DiffLineComment[],
  visibleHeader: string,
): {
  visiblePrompt: string;
  quotes: SelectionQuoteItem[];
  includedCommentIds: string[];
  truncatedCount: number;
} {
  const quotes: SelectionQuoteItem[] = [];
  const includedCommentIds: string[] = [];
  let totalChars = 0;
  let truncatedCount = 0;

  for (const comment of comments) {
    if (quotes.length >= MAX_SELECTION_QUOTES_PER_TURN) {
      truncatedCount += 1;
      continue;
    }
    const quote = diffCommentToSelectionQuote(comment);
    if (
      quote.text.length > MAX_SELECTION_QUOTE_CHARS ||
      totalChars + quote.text.length > MAX_SELECTION_QUOTES_TOTAL_CHARS
    ) {
      truncatedCount += 1;
      continue;
    }
    quotes.push(quote);
    includedCommentIds.push(comment.id);
    totalChars += quote.text.length;
  }

  return {
    visiblePrompt: visibleHeader.trim(),
    quotes,
    includedCommentIds,
    truncatedCount,
  };
}

// Namespaces historical checkpoint diff comments away from live working-tree comments for the same root.
export function buildCheckpointDiffCommentScopeKey(
  rootKey: string,
  threadId: string,
  turnId: string,
): string {
  return `${rootKey}::checkpoint::${threadId}::${turnId}`;
}
