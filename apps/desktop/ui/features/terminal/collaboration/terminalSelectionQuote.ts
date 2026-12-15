/**
 * Pure terminal selection normalization, Markdown fence quoting, and unified workbench-sync
 * insertion into the active thread composer draft.
 */
import { useDraftStore, useWorkbenchSyncStore } from "@/state";

/** Maximum normalized selection characters inserted into one composer quote block. */
export const MAX_TERMINAL_QUOTE_CHARS = 16_384;

const MAX_QUOTE_LABEL_CHARS = 48;

export interface FormattedTerminalQuote {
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

// Publishes a formatted terminal selection quote onto the unified workbench sync store for the active composer.
export function quoteTerminalSelectionToComposer(
  rawSelection: string,
  label?: string,
): QuoteSelectionResult {
  const formatted = formatTerminalSelectionQuote(rawSelection, label);
  if (!formatted) {
    return { status: "empty" };
  }
  if (useDraftStore.getState().composerReferenceTargetCount <= 0) {
    return { status: "no_composer" };
  }
  useWorkbenchSyncStore.getState().requestComposerTextInsert({
    text: formatted.text,
    source: "terminal",
  });
  return { status: "inserted", truncated: formatted.truncated };
}
