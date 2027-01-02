/**
 * Pure domain model, line-anchor catalog extraction, code-excerpt slicing, content-aware line
 * relocation, scope matching, and `pamu-quote` serialization for unified file and diff comments.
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

/** Anchor surface/side on which an inline comment is attached (`file` for plain previews). */
export type DiffCommentSide = "additions" | "deletions" | "file";

/** Normalized inclusive 1-based line range on a single diff side or plain file. */
export interface DiffLineRange {
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
}

/** One pending inline review comment anchored to a file or diff line range. */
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

/** Input payload required to draft and store a new inline file or diff comment. */
export interface DiffLineCommentDraftInput {
  filePath: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  codeExcerpt: string;
  body: string;
}

/** Valid 1-based line sets and optional line-text maps used for content-aware reconciliation. */
export interface DiffLineCatalog {
  additions: ReadonlySet<number>;
  deletions: ReadonlySet<number>;
  file?: ReadonlySet<number>;
  additionLines?: ReadonlyMap<number, string>;
  deletionLines?: ReadonlyMap<number, string>;
  fileLines?: ReadonlyMap<number, string>;
  /** Limits reconciliation to these sides (defaults to diff sides when omitted). */
  sides?: readonly DiffCommentSide[];
}

/** Maximum character length of a single inline comment note. */
export const MAX_DIFF_COMMENT_BODY_CHARS = 2_000;

/** Maximum character length of the code excerpt attached to one inline comment. */
export const MAX_DIFF_COMMENT_EXCERPT_CHARS = 4_000;

/** Maximum pending inline comments allowed per comment scope (aligned with turn quote cap). */
export const MAX_DIFF_COMMENTS_PER_ROOT = MAX_SELECTION_QUOTES_PER_TURN;

/** Maximum comment scopes retained in the bounded inline comment LRU store. */
export const MAX_DIFF_COMMENT_ROOTS = MAX_THREAD_DRAFTS;

const EMPTY_LINE_SET: ReadonlySet<number> = new Set();
const DEFAULT_DIFF_SIDES: readonly DiffCommentSide[] = [
  "additions",
  "deletions",
];
const FILE_ONLY_SIDES: readonly DiffCommentSide[] = ["file"];
const CHECKPOINT_SCOPE_MARKER = "::checkpoint::";
const BRANCH_DIFF_SCOPE_SUFFIX = "::branch-diff";

// Creates a stable client-side identifier for one pending inline comment.
export function createDiffCommentId(): string {
  return createClientId("diff-comment");
}

// Normalizes a `@pierre/diffs` diff selection range into an ordered inclusive 1-based `DiffLineRange`.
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

// Normalizes a `@pierre/diffs` plain-file selection range into an ordered inclusive 1-based `DiffLineRange`.
export function normalizeFileLineRange(
  range: Pick<SelectedLineRange, "start" | "end">,
): DiffLineRange {
  const startLine = Math.max(1, Math.min(range.start, range.end));
  const endLine = Math.max(startLine, Math.max(range.start, range.end));
  return { side: "file", startLine, endLine };
}

// Formats a concise human-readable line-range label (`L10`, `+L10`, or `-L10-L15`).
export function formatDiffLineRangeLabel(
  side: DiffCommentSide,
  startLine: number,
  endLine: number,
): string {
  const prefix = side === "deletions" ? "-" : side === "additions" ? "+" : "";
  return startLine === endLine
    ? `${prefix}L${startLine}`
    : `${prefix}L${startLine}-L${endLine}`;
}

// Strips trailing CR/LF line terminators from one raw line entry.
function trimTrailingNewline(line: string): string {
  return line.replace(/\r?\n$/, "");
}

// Clamps an excerpt string to `maxChars` using a single trailing ellipsis when truncated.
function clampExcerptText(
  joined: string,
  maxChars: number = MAX_DIFF_COMMENT_EXCERPT_CHARS,
): string {
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1))}…`;
}

// Splits plain text content into 1-based logical lines aligned with `CodeView`'s line numbering.
function splitFileContentLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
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

// Extracts valid 1-based line sets and line-text maps present on each side of a parsed diff.
export function extractDiffLineCatalog(
  fileDiffs: readonly FileDiffMetadata[],
): DiffLineCatalog {
  const maps = buildDiffLineTextMaps(fileDiffs);
  return {
    additions: new Set(maps.additions.keys()),
    deletions: new Set(maps.deletions.keys()),
    additionLines: maps.additions,
    deletionLines: maps.deletions,
    sides: DEFAULT_DIFF_SIDES,
  };
}

// Extracts a 1-based line set and line-text map for a plain code file preview.
export function extractFileLineCatalog(content: string): DiffLineCatalog {
  const lines = splitFileContentLines(content);
  const fileSet = new Set<number>();
  const fileLines = new Map<number, string>();
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNumber = idx + 1;
    fileSet.add(lineNumber);
    fileLines.set(lineNumber, lines[idx] ?? "");
  }
  return {
    additions: EMPTY_LINE_SET,
    deletions: EMPTY_LINE_SET,
    file: fileSet,
    fileLines,
    sides: FILE_ONLY_SIDES,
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
  return clampExcerptText(lines.join("\n"), maxChars);
}

// Extracts a bounded code excerpt covering `[startLine..endLine]` from plain file content.
export function extractFileCodeExcerpt(
  content: string,
  startLine: number,
  endLine: number,
  maxChars: number = MAX_DIFF_COMMENT_EXCERPT_CHARS,
): string {
  const allLines = splitFileContentLines(content);
  const low = Math.max(1, Math.min(startLine, endLine));
  const high = Math.min(
    allLines.length,
    Math.max(low, Math.max(startLine, endLine)),
  );
  if (low > high) return "";
  return clampExcerptText(allLines.slice(low - 1, high).join("\n"), maxChars);
}

// Resolves the valid line-number set corresponding to `side` inside `catalog`.
function resolveCatalogLineSet(
  catalog: DiffLineCatalog,
  side: DiffCommentSide,
): ReadonlySet<number> | undefined {
  if (side === "file") return catalog.file;
  return side === "deletions" ? catalog.deletions : catalog.additions;
}

// Resolves the line-text map corresponding to `side` inside `catalog` when present.
function resolveCatalogLineMap(
  catalog: DiffLineCatalog,
  side: DiffCommentSide,
): ReadonlyMap<number, string> | undefined {
  if (side === "file") return catalog.fileLines;
  return side === "deletions" ? catalog.deletionLines : catalog.additionLines;
}

// Returns whether every line in a comment's anchored range still exists in the refreshed catalog.
export function isDiffCommentAnchorValid(
  comment: Pick<DiffLineComment, "side" | "startLine" | "endLine">,
  catalog: DiffLineCatalog,
): boolean {
  const validSet = resolveCatalogLineSet(catalog, comment.side);
  if (!validSet) return false;
  for (let line = comment.startLine; line <= comment.endLine; line += 1) {
    if (!validSet.has(line)) return false;
  }
  return true;
}

// Checks whether the contiguous line window `[startLine..startLine+spanLength-1]` matches `excerpt`.
function matchesExcerptAtWindow(params: {
  lineMap: ReadonlyMap<number, string>;
  startLine: number;
  spanLength: number;
  excerpt: string;
  excerptLines: readonly string[];
  isClamped: boolean;
}): boolean {
  const { lineMap, startLine, spanLength, excerpt, excerptLines, isClamped } =
    params;
  const windowLines: string[] = [];
  for (let offset = 0; offset < spanLength; offset += 1) {
    const lineText = lineMap.get(startLine + offset);
    if (lineText === undefined) return false;
    windowLines.push(lineText);
  }
  const joined = windowLines.join("\n");
  if (isClamped) {
    return clampExcerptText(joined, MAX_DIFF_COMMENT_EXCERPT_CHARS) === excerpt;
  }
  if (excerptLines.length < spanLength) {
    for (let i = 0; i < excerptLines.length; i += 1) {
      if (windowLines[i] !== excerptLines[i]) return false;
    }
    return true;
  }
  return joined === excerpt;
}

// Relocates one inline comment against `lineMap`, updating lines on a unique match or marking outdated.
function reconcileSingleCommentWithLineMap(
  comment: DiffLineComment,
  lineMap: ReadonlyMap<number, string>,
): { comment: DiffLineComment; changed: boolean } {
  const excerpt = comment.codeExcerpt;
  const spanLength = Math.max(1, comment.endLine - comment.startLine + 1);
  const excerptLines = excerpt.split("\n");
  const isClamped =
    excerpt.length === MAX_DIFF_COMMENT_EXCERPT_CHARS && excerpt.endsWith("…");

  if (
    !comment.outdated &&
    matchesExcerptAtWindow({
      lineMap,
      startLine: comment.startLine,
      spanLength,
      excerpt,
      excerptLines,
      isClamped,
    })
  ) {
    return { comment, changed: false };
  }

  // Blank-only snippets cannot disambiguate relocation once moved off their original anchor.
  if (excerpt.trim().length === 0) {
    if (comment.outdated) return { comment, changed: false };
    return { comment: { ...comment, outdated: true }, changed: true };
  }

  const firstExpectedLine = isClamped ? null : (excerptLines[0] ?? null);
  let matchedStart: number | null = null;
  let matchCount = 0;

  for (const [lineNumber, lineText] of lineMap) {
    if (firstExpectedLine !== null && lineText !== firstExpectedLine) {
      continue;
    }
    if (
      matchesExcerptAtWindow({
        lineMap,
        startLine: lineNumber,
        spanLength,
        excerpt,
        excerptLines,
        isClamped,
      })
    ) {
      matchedStart = lineNumber;
      matchCount += 1;
      if (matchCount > 1) break;
    }
  }

  if (matchCount === 1 && matchedStart !== null) {
    const nextEnd = matchedStart + spanLength - 1;
    if (
      comment.startLine === matchedStart &&
      comment.endLine === nextEnd &&
      !comment.outdated
    ) {
      return { comment, changed: false };
    }
    return {
      comment: {
        ...comment,
        startLine: matchedStart,
        endLine: nextEnd,
        outdated: false,
      },
      changed: true,
    };
  }

  if (comment.outdated) return { comment, changed: false };
  return { comment: { ...comment, outdated: true }, changed: true };
}

// Re-validates pending comments for `filePath` against a refreshed catalog with content-aware line relocation.
export function reconcileDiffCommentsWithCatalog(
  comments: readonly DiffLineComment[],
  filePath: string,
  catalog: DiffLineCatalog,
): { comments: DiffLineComment[]; changed: boolean } {
  const normalizedTarget = normalizeRelativePath(filePath);
  const coveredSides = catalog.sides ?? DEFAULT_DIFF_SIDES;
  let changed = false;

  const next = comments.map((comment) => {
    if (normalizeRelativePath(comment.filePath) !== normalizedTarget) {
      return comment;
    }
    if (!coveredSides.includes(comment.side)) {
      return comment;
    }
    const lineMap = resolveCatalogLineMap(catalog, comment.side);
    if (lineMap && comment.codeExcerpt.length > 0) {
      const result = reconcileSingleCommentWithLineMap(comment, lineMap);
      if (result.changed) changed = true;
      return result.comment;
    }
    const nextOutdated = !isDiffCommentAnchorValid(comment, catalog);
    if (nextOutdated === comment.outdated) return comment;
    changed = true;
    return { ...comment, outdated: nextOutdated };
  });

  return { comments: changed ? next : [...comments], changed };
}

// Formats a bounded code-excerpt quote block without a review note for one-click line quoting.
export function buildLineRangeSelectionQuote(params: {
  filePath: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  codeExcerpt: string;
}): SelectionQuoteItem {
  const filePath = normalizeRelativePath(params.filePath);
  const startLine = Math.max(1, Math.min(params.startLine, params.endLine));
  const endLine = Math.max(
    startLine,
    Math.max(params.startLine, params.endLine),
  );
  const rangeLabel = formatDiffLineRangeLabel(params.side, startLine, endLine);
  const header = `${filePath}:${rangeLabel}`;
  const excerpt = params.codeExcerpt.trim();

  let text = excerpt ? `${header}\n\`\`\`\n${excerpt}\n\`\`\`` : header;
  if (text.length > MAX_SELECTION_QUOTE_CHARS) {
    const budgetForExcerpt = MAX_SELECTION_QUOTE_CHARS - header.length - 12;
    if (excerpt && budgetForExcerpt > 32) {
      const trimmedExcerpt = `${excerpt.slice(0, budgetForExcerpt - 1)}…`;
      text = `${header}\n\`\`\`\n${trimmedExcerpt}\n\`\`\``;
    } else {
      text = header.slice(0, MAX_SELECTION_QUOTE_CHARS);
    }
  }

  return {
    id: createClientId("quote"),
    sourceKind: params.side === "file" ? "file" : "diff",
    path: filePath,
    text,
  };
}

// Formats a single inline comment as a bounded `SelectionQuoteItem` for `pamu-quote` serialization.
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
    sourceKind: comment.side === "file" ? "file" : "diff",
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

// Computes the total serialized quote characters across a batch of inline comments.
export function totalDiffCommentsQuoteChars(
  comments: readonly DiffLineComment[],
): number {
  let total = 0;
  for (const comment of comments) {
    total += diffCommentToSelectionQuote(comment).text.length;
  }
  return total;
}

// Converts pending inline comments into bounded `SelectionQuoteItem[]` and a concise visible review prompt.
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

// Namespaces Branch vs Base diff comments away from working-tree comments for the same root.
export function buildBranchDiffCommentScopeKey(rootKey: string): string {
  return `${rootKey}${BRANCH_DIFF_SCOPE_SUFFIX}`;
}

// Namespaces historical checkpoint diff comments away from live working-tree comments for the same root.
export function buildCheckpointDiffCommentScopeKey(
  rootKey: string,
  threadId: string,
  turnId: string,
): string {
  return `${rootKey}${CHECKPOINT_SCOPE_MARKER}${threadId}::${turnId}`;
}

// Returns whether a comment scope key belongs to `workspaceId` (main root, worktrees, branch diffs, or checkpoints).
export function matchesWorkspaceCommentScope(
  scopeKey: string,
  workspaceId: string,
): boolean {
  return scopeKey === workspaceId || scopeKey.startsWith(`${workspaceId}::`);
}

// Returns whether a comment scope key matches `rootKey`, its branch-diff scope, or a nested checkpoint scope.
export function matchesExecutionRootCommentScope(
  scopeKey: string,
  rootKey: string,
): boolean {
  return (
    scopeKey === rootKey ||
    scopeKey === buildBranchDiffCommentScopeKey(rootKey) ||
    scopeKey.startsWith(`${rootKey}${CHECKPOINT_SCOPE_MARKER}`)
  );
}

// Returns whether a comment scope key belongs to any checkpoint of `threadId`.
export function matchesThreadCheckpointCommentScope(
  scopeKey: string,
  threadId: string,
): boolean {
  return scopeKey.includes(`${CHECKPOINT_SCOPE_MARKER}${threadId}::`);
}

// Returns whether a comment scope key targets the exact `(threadId, turnId)` checkpoint.
export function matchesCheckpointCommentScope(
  scopeKey: string,
  threadId: string,
  turnId: string,
): boolean {
  return scopeKey.endsWith(`${CHECKPOINT_SCOPE_MARKER}${threadId}::${turnId}`);
}
