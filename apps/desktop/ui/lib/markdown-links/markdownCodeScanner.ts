/**
 * Shared CommonMark fenced code block and exact-length inline backtick scanner.
 * Strips optional blockquote prefixes so quoted fenced blocks stay intact while
 * mapping only plain prose segments outside code blocks and inline code spans.
 */

const BLOCKQUOTE_PREFIX_PATTERN = /^(?: {0,3}>\s?)+/;
const MARKDOWN_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export interface ActiveCodeFence {
  marker: "`" | "~";
  length: number;
  quoteDepth: number;
}

// Counts leading blockquote `>` nesting depth and returns the remaining inner line text.
function stripBlockquotePrefix(line: string): {
  quoteDepth: number;
  prefix: string;
  body: string;
} {
  const match = BLOCKQUOTE_PREFIX_PATTERN.exec(line);
  if (!match) return { quoteDepth: 0, prefix: "", body: line };
  const prefix = match[0];
  let quoteDepth = 0;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] === ">") quoteDepth += 1;
  }
  return { quoteDepth, prefix, body: line.slice(prefix.length) };
}

// Parses an opening CommonMark fence line (rejecting backticks inside backtick info strings).
function parseOpeningFence(
  body: string,
  quoteDepth: number,
): ActiveCodeFence | null {
  const match = MARKDOWN_FENCE_PATTERN.exec(body);
  if (!match) return null;
  const sequence = match[1] ?? "";
  const marker = sequence[0] as "`" | "~";
  const infoString = match[2] ?? "";
  if (marker === "`" && infoString.includes("`")) {
    return null;
  }
  return { marker, length: sequence.length, quoteDepth };
}

// Reports whether `body` closes `activeFence` (matching marker, >= length, whitespace-only tail).
function isClosingFence(body: string, activeFence: ActiveCodeFence): boolean {
  const match = MARKDOWN_FENCE_PATTERN.exec(body);
  if (!match) return false;
  const sequence = match[1] ?? "";
  if (
    sequence[0] !== activeFence.marker ||
    sequence.length < activeFence.length
  ) {
    return false;
  }
  return /^[ \t\r]*$/.test(match[2] ?? "");
}

// Finds the next contiguous backtick run matching `targetLength` exactly per CommonMark rules.
function findExactBacktickRun(
  text: string,
  fromIndex: number,
  targetLength: number,
): number {
  let cursor = fromIndex;
  while (cursor < text.length) {
    const runStart = text.indexOf("`", cursor);
    if (runStart === -1) return -1;
    let runEnd = runStart + 1;
    while (text[runEnd] === "`") {
      runEnd += 1;
    }
    if (runEnd - runStart === targetLength) {
      return runStart;
    }
    cursor = runEnd;
  }
  return -1;
}

// Applies `mapSegment` only to prose outside exact-length inline backtick code spans on one line.
function mapLineOutsideInlineCode(
  line: string,
  mapSegment: (prose: string) => string,
): string {
  if (!line.includes("`")) {
    return mapSegment(line);
  }
  let output = "";
  let cursor = 0;
  while (cursor < line.length) {
    const codeStart = line.indexOf("`", cursor);
    if (codeStart === -1) {
      output += mapSegment(line.slice(cursor));
      break;
    }
    if (codeStart > cursor) {
      output += mapSegment(line.slice(cursor, codeStart));
    }
    let runEnd = codeStart + 1;
    while (line[runEnd] === "`") {
      runEnd += 1;
    }
    const runLength = runEnd - codeStart;
    const closeIndex = findExactBacktickRun(line, runEnd, runLength);
    if (closeIndex === -1) {
      output += line.slice(codeStart, runEnd);
      cursor = runEnd;
      continue;
    }
    output += line.slice(codeStart, closeIndex + runLength);
    cursor = closeIndex + runLength;
  }
  return output;
}

// Maps every prose segment outside fenced code blocks (including blockquoted fences) and inline code spans.
export function mapMarkdownProseOutsideCode(
  markdown: string,
  mapSegment: (prose: string) => string,
): string {
  let output = "";
  let cursor = 0;
  let activeFence: ActiveCodeFence | null = null;

  while (cursor < markdown.length) {
    const newlineIndex = markdown.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(cursor, lineEnd);
    const newline = newlineIndex === -1 ? "" : "\n";
    const { quoteDepth, prefix, body } = stripBlockquotePrefix(line);

    if (activeFence) {
      if (quoteDepth < activeFence.quoteDepth) {
        // Leaving the enclosing blockquote terminates any unclosed quoted fence.
        activeFence = null;
        output += prefix + mapLineOutsideInlineCode(body, mapSegment) + newline;
      } else {
        output += line + newline;
        if (isClosingFence(body, activeFence)) {
          activeFence = null;
        }
      }
    } else {
      const openingFence = parseOpeningFence(body, quoteDepth);
      if (openingFence) {
        output += line + newline;
        activeFence = openingFence;
      } else {
        output += prefix + mapLineOutsideInlineCode(body, mapSegment) + newline;
      }
    }

    cursor = lineEnd + newline.length;
  }

  return output;
}
