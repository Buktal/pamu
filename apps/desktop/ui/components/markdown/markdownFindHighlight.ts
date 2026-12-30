/**
 * Non-destructive in-thread Markdown search highlighting via the CSS Custom Highlight API.
 * Provides shared case-insensitive text scanning, source-to-DOM match alignment when Markdown
 * syntax (URLs, code-fence tags) causes source and rendered match counts to diverge, and
 * block-scoped Range painting that skips hidden KaTeX and code-block chrome.
 */

import {
  MARKDOWN_CODE_CHROME_ATTR,
  MARKDOWN_CONTENT_ATTR,
} from "./MarkdownContent";

export interface TextMatchSpan {
  start: number;
  end: number;
}

export interface TextRunMatchRange {
  startRun: number;
  startOffset: number;
  endRun: number;
  endOffset: number;
}

export interface MarkdownHighlightResult {
  supported: boolean;
  totalRanges: number;
  activeHighlighted: boolean;
}

export interface MarkdownSourceMatchContext {
  text: string;
  start: number;
  end: number;
}

export interface ActiveMarkdownFindTarget {
  occurrenceInTarget: number;
  totalSourceMatchesInTarget?: number;
  sourceContext?: MarkdownSourceMatchContext;
}

export interface DomMatchCandidate {
  blockText: string;
  startInBlock: number;
  endInBlock: number;
}

interface CssHighlightRegistryLike {
  set: (name: string, highlight: Highlight) => void;
  delete: (name: string) => void;
}

type HighlightConstructorLike = new (...ranges: Range[]) => Highlight;

/** Registered CSS Custom Highlight names styled in App.css with --find-highlight tokens. */
export const FIND_HIGHLIGHT_NAME = "pamu-find-match";
export const FIND_HIGHLIGHT_ACTIVE_NAME = "pamu-find-match-active";

const BLOCK_BOUNDARY_SELECTOR =
  "p, li, pre, h1, h2, h3, h4, h5, h6, td, th, blockquote";
const CONTEXT_WINDOW_CHARS = 24;

// Normalizes a raw user search query into a trimmed lowercase substring needle.
export function normalizeSearchNeedle(rawQuery: string): string {
  return rawQuery.trim().toLowerCase();
}

// Finds all non-overlapping spans of a pre-normalized lowercase needle inside a pre-lowercased haystack.
export function findNormalizedSpans(
  lowerHaystack: string,
  normalizedNeedle: string,
): TextMatchSpan[] {
  if (
    normalizedNeedle.length === 0 ||
    lowerHaystack.length < normalizedNeedle.length
  ) {
    return [];
  }
  const spans: TextMatchSpan[] = [];
  let cursor = 0;
  while (cursor <= lowerHaystack.length - normalizedNeedle.length) {
    const found = lowerHaystack.indexOf(normalizedNeedle, cursor);
    if (found === -1) break;
    const end = found + normalizedNeedle.length;
    spans.push({ start: found, end });
    cursor = end;
  }
  return spans;
}

// Finds all non-overlapping case-insensitive spans of a pre-normalized lowercase needle inside text.
export function findCaseInsensitiveSpans(
  text: string,
  normalizedNeedle: string,
): TextMatchSpan[] {
  if (normalizedNeedle.length === 0 || text.length < normalizedNeedle.length) {
    return [];
  }
  return findNormalizedSpans(text.toLowerCase(), normalizedNeedle);
}

// Reads the browser's CSS Custom Highlight registry and constructor when supported.
function getCssHighlightApi(): {
  registry: CssHighlightRegistryLike;
  HighlightCtor: HighlightConstructorLike;
} | null {
  if (typeof globalThis === "undefined") return null;
  const css: { highlights?: CssHighlightRegistryLike } | undefined =
    globalThis.CSS;
  const HighlightCtor: HighlightConstructorLike | undefined =
    globalThis.Highlight;
  if (
    css?.highlights &&
    typeof css.highlights.set === "function" &&
    typeof css.highlights.delete === "function" &&
    typeof HighlightCtor === "function"
  ) {
    return { registry: css.highlights, HighlightCtor };
  }
  return null;
}

// Maps case-insensitive substring matches across a sequence of contiguous text runs back into run-local offsets.
export function computeTextRunMatchRanges(
  runs: readonly string[],
  rawQuery: string,
): TextRunMatchRange[] {
  const needle = normalizeSearchNeedle(rawQuery);
  if (needle.length === 0 || runs.length === 0) return [];

  const starts: number[] = [];
  let combined = "";
  for (const run of runs) {
    starts.push(combined.length);
    combined += run;
  }

  const spans = findCaseInsensitiveSpans(combined, needle);
  if (spans.length === 0) return [];

  // Resolves a global character offset into its owning run index and local offset.
  const locate = (
    globalOffset: number,
    isEnd: boolean,
  ): { run: number; offset: number } => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      const start = starts[mid] ?? 0;
      if (isEnd ? start < globalOffset : start <= globalOffset) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return { run: low, offset: globalOffset - (starts[low] ?? 0) };
  };

  return spans.map((span) => {
    const startPos = locate(span.start, false);
    const endPos = locate(span.end, true);
    return {
      startRun: startPos.run,
      startOffset: startPos.offset,
      endRun: endPos.run,
      endOffset: endPos.offset,
    };
  });
}

interface CodeFenceState {
  char: "`" | "~";
  length: number;
}

// Matches a CommonMark fenced code block opener line (```lang or ~~~lang), rejecting inline backtick spans.
function matchCodeFenceOpener(line: string): CodeFenceState | null {
  const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const info = match[2] ?? "";
  if (!fence) return null;
  const char = fence[0] as "`" | "~";
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: fence.length };
}

// Checks whether a line closes the currently open fenced code block.
function isCodeFenceCloser(line: string, openFence: CodeFenceState): boolean {
  const match = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (!match?.[1]) return false;
  return match[1][0] === openFence.char && match[1].length >= openFence.length;
}

// Computes the active fenced code block state immediately before the given line start offset.
function getOpenFenceBeforeOffset(
  sourceText: string,
  lineStart: number,
): CodeFenceState | null {
  let openFence: CodeFenceState | null = null;
  let cursor = 0;
  while (cursor < lineStart) {
    const nextNewline = sourceText.indexOf("\n", cursor);
    const end =
      nextNewline === -1 || nextNewline >= lineStart ? lineStart : nextNewline;
    const rawLine = sourceText.slice(cursor, end).replace(/\r$/, "");
    if (openFence === null) {
      openFence = matchCodeFenceOpener(rawLine);
    } else if (isCodeFenceCloser(rawLine, openFence)) {
      openFence = null;
    }
    if (nextNewline === -1 || nextNewline >= lineStart) break;
    cursor = nextNewline + 1;
  }
  return openFence;
}

// Finds inline backtick-delimited code spans on a single prose line so code syntax is not misread as link URLs.
function findInlineCodeSpansOnLine(line: string): TextMatchSpan[] {
  const spans: TextMatchSpan[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let tickLen = 0;
    while (i + tickLen < line.length && line[i + tickLen] === "`") {
      tickLen += 1;
    }
    // Find the next exact-length backtick run closing this inline code span.
    let closeIndex = -1;
    let scan = i + tickLen;
    while (scan < line.length) {
      if (line[scan] !== "`") {
        scan += 1;
        continue;
      }
      let runLen = 0;
      while (scan + runLen < line.length && line[scan + runLen] === "`") {
        runLen += 1;
      }
      if (runLen === tickLen) {
        closeIndex = scan + runLen;
        break;
      }
      scan += runLen;
    }
    if (closeIndex !== -1) {
      spans.push({ start: i, end: closeIndex });
      i = closeIndex;
    } else {
      i += tickLen;
    }
  }
  return spans;
}

// Checks whether a Markdown source match lies inside non-rendered syntax (link/image URL or code-fence header/closer).
export function isSpanInNonRenderedMarkdownSyntax(
  sourceText: string,
  start: number,
  end: number,
): boolean {
  const lineStart = sourceText.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const lineEndIndex = sourceText.indexOf("\n", end);
  const lineEnd = lineEndIndex === -1 ? sourceText.length : lineEndIndex;
  const line = sourceText.slice(lineStart, lineEnd).replace(/\r$/, "");

  const openFence = getOpenFenceBeforeOffset(sourceText, lineStart);
  if (openFence !== null) {
    // Only the closing fence delimiter is non-rendered; code lines inside a fenced block are always visible.
    return isCodeFenceCloser(line, openFence);
  }

  // Fenced code opening lines (```lang or ~~~lang) render language chrome outside searchable prose.
  if (matchCodeFenceOpener(line) !== null) {
    return true;
  }

  // Spans inside inline code (`handlers[k](foo)`) are visible literal text, never Markdown link destinations.
  const inlineCodeSpans = findInlineCodeSpansOnLine(line);
  const relStart = start - lineStart;
  const relEnd = end - lineStart;
  if (
    inlineCodeSpans.some((span) => relStart >= span.start && relEnd <= span.end)
  ) {
    return false;
  }

  // Inline Markdown link/image destinations `](url)` are stored in attributes rather than visible text nodes.
  const beforeOnLine = sourceText.slice(lineStart, start);
  const afterOnLine = sourceText.slice(end, lineEnd);
  let searchFrom = beforeOnLine.length;
  while (searchFrom >= 2) {
    const openDest = beforeOnLine.lastIndexOf("](", searchFrom - 1);
    if (openDest === -1) break;
    const openerInInlineCode = inlineCodeSpans.some(
      (span) => openDest >= span.start && openDest < span.end,
    );
    if (!openerInInlineCode) {
      const closeBeforeMatch = beforeOnLine.indexOf(")", openDest + 2);
      const closeAfterMatch = afterOnLine.indexOf(")");
      if (closeBeforeMatch === -1 && closeAfterMatch !== -1) {
        return true;
      }
      break;
    }
    searchFrom = openDest;
  }
  return false;
}

// Strips lightweight Markdown delimiters from a surrounding snippet for source-to-DOM context comparison.
function normalizeContextSnippet(raw: string): string {
  return raw
    .replace(/\]\([^)\n]*\)/g, "")
    .replace(/[`*_~[\]]+/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

// Counts matching trailing characters between two left-context strings.
function commonSuffixLength(a: string, b: string): number {
  let count = 0;
  let ia = a.length - 1;
  let ib = b.length - 1;
  while (ia >= 0 && ib >= 0 && a[ia] === b[ib]) {
    count += 1;
    ia -= 1;
    ib -= 1;
  }
  return count;
}

// Counts matching leading characters between two right-context strings.
function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let count = 0;
  while (count < limit && a[count] === b[count]) {
    count += 1;
  }
  return count;
}

// Resolves which DOM match candidate corresponds to the active source match, handling Markdown syntax count divergence.
export function resolveActiveDomMatchIndex(
  candidates: readonly DomMatchCandidate[],
  activeTarget: ActiveMarkdownFindTarget,
): number {
  if (candidates.length === 0) return -1;

  // Fast path: when source and DOM match counts agree (or no source context is supplied), use exact ordinal alignment.
  if (
    activeTarget.totalSourceMatchesInTarget === undefined ||
    activeTarget.totalSourceMatchesInTarget === candidates.length ||
    !activeTarget.sourceContext
  ) {
    return activeTarget.occurrenceInTarget >= 0 &&
      activeTarget.occurrenceInTarget < candidates.length
      ? activeTarget.occurrenceInTarget
      : -1;
  }

  const { text: sourceText, start, end } = activeTarget.sourceContext;
  if (isSpanInNonRenderedMarkdownSyntax(sourceText, start, end)) {
    return -1;
  }

  // Filter out non-rendered syntax spans from raw source matches; when remaining count matches DOM, ordinal is exact.
  const needle = normalizeSearchNeedle(sourceText.slice(start, end));
  const visibleSourceSpans = findCaseInsensitiveSpans(
    sourceText,
    needle,
  ).filter(
    (span) =>
      !isSpanInNonRenderedMarkdownSyntax(sourceText, span.start, span.end),
  );
  const visibleOrdinal = visibleSourceSpans.findIndex(
    (span) => span.start === start && span.end === end,
  );
  if (
    visibleOrdinal !== -1 &&
    visibleSourceSpans.length === candidates.length
  ) {
    return visibleOrdinal;
  }

  const sourceLeft = normalizeContextSnippet(
    sourceText.slice(Math.max(0, start - CONTEXT_WINDOW_CHARS), start),
  );
  const sourceRight = normalizeContextSnippet(
    sourceText.slice(
      end,
      Math.min(sourceText.length, end + CONTEXT_WINDOW_CHARS),
    ),
  );
  const sourceRatio =
    visibleOrdinal !== -1 && visibleSourceSpans.length > 0
      ? visibleOrdinal / visibleSourceSpans.length
      : sourceText.length > 0
        ? start / sourceText.length
        : 0;

  let bestIndex = -1;
  let bestScore = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    const domLeft = normalizeContextSnippet(
      candidate.blockText.slice(
        Math.max(0, candidate.startInBlock - CONTEXT_WINDOW_CHARS),
        candidate.startInBlock,
      ),
    );
    const domRight = normalizeContextSnippet(
      candidate.blockText.slice(
        candidate.endInBlock,
        Math.min(
          candidate.blockText.length,
          candidate.endInBlock + CONTEXT_WINDOW_CHARS,
        ),
      ),
    );
    const score =
      commonSuffixLength(sourceLeft, domLeft) +
      commonPrefixLength(sourceRight, domRight);
    const domRatio = candidates.length > 0 ? i / candidates.length : 0;
    const distance = Math.abs(sourceRatio - domRatio);

    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      bestScore = score;
      bestDistance = distance;
      bestIndex = i;
    }
  }

  return bestIndex;
}

// Collects visible DOM text nodes grouped by nearest Markdown block element, skipping hidden KaTeX and code-block chrome.
function collectVisibleBlockTextGroups(root: Element): Text[][] {
  const groups: Text[][] = [];
  const groupMap = new Map<Element, Text[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || node.nodeValue.length === 0) {
        return NodeFilter.FILTER_REJECT;
      }
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
        return NodeFilter.FILTER_REJECT;
      }
      if (
        parent.closest(
          `[aria-hidden='true'], .katex-mathml, [${MARKDOWN_CODE_CHROME_ATTR}]`,
        )
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const blockOwner =
      textNode.parentElement?.closest(BLOCK_BOUNDARY_SELECTOR) ?? root;
    const bucket = groupMap.get(blockOwner);
    if (bucket) {
      bucket.push(textNode);
    } else {
      const nextBucket = [textNode];
      groupMap.set(blockOwner, nextBucket);
      groups.push(nextBucket);
    }
    current = walker.nextNode();
  }
  return groups;
}

// Clears all registered Pamu in-thread find highlights from the document registry.
export function clearMarkdownFindHighlights(): void {
  const api = getCssHighlightApi();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT_NAME);
  api.registry.delete(FIND_HIGHLIGHT_ACTIVE_NAME);
}

// Collects all DOM Ranges and alignment candidates within a single mounted Markdown root.
function collectRootMatchEntries(
  root: Element,
  needle: string,
): Array<{ range: Range; candidate: DomMatchCandidate }> {
  const blockGroups = collectVisibleBlockTextGroups(root);
  if (blockGroups.length === 0) return [];

  const blocks = blockGroups.map((textNodes) => {
    const runs = textNodes.map((node) => node.nodeValue ?? "");
    return {
      textNodes,
      runs,
      blockText: runs.join(""),
    };
  });

  const entries: Array<{ range: Range; candidate: DomMatchCandidate }> = [];

  for (const { textNodes, runs, blockText } of blocks) {
    const runStarts: number[] = [];
    let offset = 0;
    for (const run of runs) {
      runStarts.push(offset);
      offset += run.length;
    }

    const matchRanges = computeTextRunMatchRanges(runs, needle);
    for (const spec of matchRanges) {
      const startNode = textNodes[spec.startRun];
      const endNode = textNodes[spec.endRun];
      if (!startNode || !endNode) continue;
      const range = document.createRange();
      range.setStart(startNode, spec.startOffset);
      range.setEnd(endNode, spec.endOffset);
      const startInBlock = (runStarts[spec.startRun] ?? 0) + spec.startOffset;
      const endInBlock = (runStarts[spec.endRun] ?? 0) + spec.endOffset;
      entries.push({
        range,
        candidate: {
          blockText,
          startInBlock,
          endInBlock,
        },
      });
    }
  }

  return entries;
}

// Registers non-destructive CSS highlights for all mounted Markdown segments within container.
export function applyMarkdownFindHighlights(
  container: Element | null,
  rawQuery: string,
  activeTarget: ActiveMarkdownFindTarget | null,
  isActiveRoot?: (root: Element) => boolean,
): MarkdownHighlightResult {
  const api = getCssHighlightApi();
  if (!api || !container || typeof document === "undefined") {
    return { supported: false, totalRanges: 0, activeHighlighted: false };
  }

  const needle = rawQuery.trim();
  if (needle.length === 0) {
    clearMarkdownFindHighlights();
    return { supported: true, totalRanges: 0, activeHighlighted: false };
  }

  const passiveRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const markdownRoots = container.querySelectorAll(
    `[${MARKDOWN_CONTENT_ATTR}]`,
  );

  for (const root of markdownRoots) {
    const entries = collectRootMatchEntries(root, needle);
    if (entries.length === 0) continue;

    const isActiveTarget =
      activeTarget !== null && (isActiveRoot ? isActiveRoot(root) : true);

    const activeDomIndex = isActiveTarget
      ? resolveActiveDomMatchIndex(
          entries.map((entry) => entry.candidate),
          activeTarget,
        )
      : -1;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      if (i === activeDomIndex) {
        activeRanges.push(entry.range);
      } else {
        passiveRanges.push(entry.range);
      }
    }
  }

  if (passiveRanges.length > 0) {
    api.registry.set(
      FIND_HIGHLIGHT_NAME,
      new api.HighlightCtor(...passiveRanges),
    );
  } else {
    api.registry.delete(FIND_HIGHLIGHT_NAME);
  }

  if (activeRanges.length > 0) {
    api.registry.set(
      FIND_HIGHLIGHT_ACTIVE_NAME,
      new api.HighlightCtor(...activeRanges),
    );
  } else {
    api.registry.delete(FIND_HIGHLIGHT_ACTIVE_NAME);
  }

  return {
    supported: true,
    totalRanges: passiveRanges.length + activeRanges.length,
    activeHighlighted: activeRanges.length > 0,
  };
}
