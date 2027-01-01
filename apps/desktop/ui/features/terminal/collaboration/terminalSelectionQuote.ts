/**
 * Pure terminal selection normalization, Markdown fence quoting, and unified workbench-sync
 * insertion into the active thread composer draft.
 */
import { useDraftStore } from "@/state";

/** Maximum normalized selection characters inserted into one composer quote block. */
export const MAX_TERMINAL_QUOTE_CHARS = 16_384;

const MAX_QUOTE_LABEL_CHARS = 48;

export interface FormattedTerminalQuote {
  text: string;
  truncated: boolean;
}

export interface TerminalBufferLineLike {
  translateToString: (trimRight?: boolean) => string;
  isWrapped?: boolean;
}

export interface TerminalBufferLike {
  length: number;
  getLine: (y: number) => TerminalBufferLineLike | undefined;
}

export interface TerminalBufferTailResult {
  text: string;
  truncated: boolean;
}

export type QuoteSelectionResult =
  | { status: "inserted"; truncated: boolean }
  | { status: "empty" }
  | { status: "no_composer" };

// Normalizes CRLF/CR line endings, strips trailing horizontal whitespace, and trims empty boundary lines.
function normalizeSelectionText(raw: string): string {
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""));

  let start = 0;
  while (start < lines.length && lines[start]?.trim().length === 0) {
    start += 1;
  }
  let end = lines.length;
  while (end > start && lines[end - 1]?.trim().length === 0) {
    end -= 1;
  }
  return lines.slice(start, end).join("\n");
}

// Computes the shortest backtick fence guaranteed not to collide with backticks inside `body`.
function computeMarkdownFence(body: string): string {
  let maxRun = 2;
  const matches = body.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
  }
  return "`".repeat(maxRun + 1);
}

// Sanitizes a terminal tab label so it stays single-line and safe inside a Markdown fence info string.
function sanitizeQuoteLabel(label?: string): string | null {
  if (!label) return null;
  const cleaned = label
    .replace(/[`\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_QUOTE_LABEL_CHARS
    ? `${cleaned.slice(0, MAX_QUOTE_LABEL_CHARS - 1)}…`
    : cleaned;
}

// Formats a terminal selection into a normalized bounded Markdown quote block for composer insertion.
export function formatTerminalSelectionQuote(
  rawSelection: string,
  label?: string,
): FormattedTerminalQuote | null {
  const normalized = normalizeSelectionText(rawSelection);
  if (normalized.length === 0) {
    return null;
  }

  let body = normalized;
  let truncated = false;
  if (body.length > MAX_TERMINAL_QUOTE_CHARS) {
    // Avoid splitting a UTF-16 surrogate pair when truncating at the upper character bound.
    let cut = MAX_TERMINAL_QUOTE_CHARS;
    const prevCode = body.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
    body = `${body.slice(0, cut)}\n... [truncated]`;
    truncated = true;
  }

  const fence = computeMarkdownFence(body);
  const safeLabel = sanitizeQuoteLabel(label);
  const header = safeLabel
    ? `${fence}terminal (${safeLabel})`
    : `${fence}terminal`;
  return {
    text: `${header}\n${body}\n${fence}`,
    truncated,
  };
}

// Reads the last non-empty logical lines from an xterm buffer up to `maxChars`, preserving newest output.
export function readTerminalBufferTail(
  buffer: TerminalBufferLike | null | undefined,
  maxChars: number = MAX_TERMINAL_QUOTE_CHARS,
): TerminalBufferTailResult {
  if (!buffer || buffer.length <= 0 || maxChars <= 0) {
    return { text: "", truncated: false };
  }

  let end = buffer.length - 1;
  while (end >= 0) {
    const line = buffer.getLine(end);
    if (line && line.translateToString(true).trim().length > 0) {
      break;
    }
    end -= 1;
  }
  if (end < 0) {
    return { text: "", truncated: false };
  }

  const collected: string[] = [];
  let totalChars = 0;
  let truncated = false;
  let row = end;

  while (row >= 0) {
    const parts: string[] = [];
    let current = row;
    while (current >= 0) {
      const line = buffer.getLine(current);
      if (!line) break;
      parts.push(line.translateToString(current === row));
      const wrapped = Boolean(line.isWrapped);
      current -= 1;
      if (!wrapped) break;
    }
    row = current;
    const logicalLine = parts
      .reverse()
      .join("")
      .replace(/[ \t]+$/g, "");
    const nextLength =
      totalChars + (collected.length > 0 ? 1 : 0) + logicalLine.length;

    if (nextLength > maxChars) {
      if (collected.length === 0) {
        let start = logicalLine.length - maxChars;
        const firstCode = logicalLine.charCodeAt(start);
        if (
          firstCode >= 0xdc00 &&
          firstCode <= 0xdfff &&
          start + 1 < logicalLine.length
        ) {
          start += 1;
        }
        collected.push(logicalLine.slice(start));
      }
      truncated = true;
      break;
    }

    collected.push(logicalLine);
    totalChars = nextLength;
  }

  while (
    collected.length > 0 &&
    collected[collected.length - 1]?.trim().length === 0
  ) {
    collected.pop();
  }

  return {
    text: collected.reverse().join("\n"),
    truncated,
  };
}

// Formats the recent non-empty terminal buffer tail into a bounded Markdown quote block.
export function formatTerminalBufferTailQuote(
  buffer: TerminalBufferLike | null | undefined,
  label?: string,
  maxChars: number = MAX_TERMINAL_QUOTE_CHARS,
): FormattedTerminalQuote | null {
  const tail = readTerminalBufferTail(buffer, maxChars);
  if (tail.text.trim().length === 0) {
    return null;
  }
  const body = tail.truncated ? `... [truncated]\n${tail.text}` : tail.text;
  const fence = computeMarkdownFence(body);
  const safeLabel = sanitizeQuoteLabel(label);
  const header = safeLabel
    ? `${fence}terminal (${safeLabel})`
    : `${fence}terminal`;
  return {
    text: `${header}\n${body}\n${fence}`,
    truncated: tail.truncated,
  };
}

// Publishes a formatted terminal selection quote onto the unified composer insert queue for the active composer.
export function quoteTerminalSelectionToComposer(
  rawSelection: string,
  label?: string,
): QuoteSelectionResult {
  const formatted = formatTerminalSelectionQuote(rawSelection, label);
  if (!formatted) {
    return { status: "empty" };
  }
  const inserted = useDraftStore.getState().enqueueComposerInsert({
    kind: "text",
    text: formatted.text,
    source: "terminal",
  });
  if (!inserted) {
    return { status: "no_composer" };
  }
  return { status: "inserted", truncated: formatted.truncated };
}

// Publishes the active terminal buffer tail onto the unified composer insert queue for the active composer.
export function quoteTerminalBufferTailToComposer(
  buffer: TerminalBufferLike | null | undefined,
  label?: string,
  maxChars: number = MAX_TERMINAL_QUOTE_CHARS,
): QuoteSelectionResult {
  const formatted = formatTerminalBufferTailQuote(buffer, label, maxChars);
  if (!formatted) {
    return { status: "empty" };
  }
  const inserted = useDraftStore.getState().enqueueComposerInsert({
    kind: "text",
    text: formatted.text,
    source: "terminal",
  });
  if (!inserted) {
    return { status: "no_composer" };
  }
  return { status: "inserted", truncated: formatted.truncated };
}
