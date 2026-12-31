/**
 * Pure serialization, parsing, and Zod validation for quoted text and PPTX element excerpts
 * carried by composer turns (`pamu-quote` fenced block appended after the visible prompt text).
 */
import {
  MAX_BROWSER_URL_CHARS,
  MAX_PPTX_ELEMENT_COMMENT_CHARS,
  MAX_SELECTION_QUOTE_CHARS,
  MAX_SELECTION_QUOTES_PER_TURN,
  MAX_SELECTION_QUOTES_TOTAL_CHARS,
  MAX_WEB_ELEMENT_HTML_CHARS,
} from "@pamu/contracts";
import { z } from "zod";

export const SELECTION_QUOTE_SOURCE_KINDS = [
  "user",
  "assistant",
  "reasoning",
  "tool",
  "file",
  "diff",
  "pptx",
  "web",
] as const;

export const PPTX_ELEMENT_NODE_TYPES = [
  "slide",
  "shape",
  "picture",
  "chart",
  "table",
  "table-cell",
] as const;

export type SelectionQuoteSourceKind =
  (typeof SELECTION_QUOTE_SOURCE_KINDS)[number];

export const PptxElementQuoteMetaSchema = z.object({
  slideNumber: z.number().int().min(1),
  slidePart: z.string().min(1).max(160),
  nodeId: z.string().min(1).max(160),
  nodeName: z.string().max(160),
  nodeType: z.enum(PPTX_ELEMENT_NODE_TYPES),
  rowIndex: z.number().int().min(0).optional(),
  cellIndex: z.number().int().min(0).optional(),
  bounds: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().min(0),
    height: z.number().finite().min(0),
  }),
  comment: z.string().min(1).max(MAX_PPTX_ELEMENT_COMMENT_CHARS).optional(),
});

export type PptxElementQuoteMeta = z.infer<typeof PptxElementQuoteMetaSchema>;

export const WebElementQuoteMetaSchema = z.object({
  pageUrl: z.string().min(1).max(MAX_BROWSER_URL_CHARS),
  pageTitle: z.string().max(200),
  selector: z.string().min(1).max(300),
  tagName: z.string().min(1).max(64),
  elementId: z.string().max(120).optional(),
  classes: z.array(z.string().max(80)).max(16),
  role: z.string().max(80).optional(),
  ariaLabel: z.string().max(200).optional(),
  outerHtmlPreview: z.string().max(MAX_WEB_ELEMENT_HTML_CHARS),
  rect: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().min(0),
    height: z.number().finite().min(0),
  }),
  computedStyle: z.object({
    color: z.string().max(80),
    backgroundColor: z.string().max(80),
    fontSize: z.string().max(40),
    fontFamily: z.string().max(120),
  }),
});

export type WebElementQuoteMeta = z.infer<typeof WebElementQuoteMetaSchema>;

export const DIFF_COMMENT_SIDES = ["additions", "deletions"] as const;

export const DiffCommentQuoteMetaSchema = z.object({
  side: z.enum(DIFF_COMMENT_SIDES),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  comment: z.string().min(1).max(2000),
  outdated: z.boolean().optional(),
});

export type DiffCommentQuoteMeta = z.infer<typeof DiffCommentQuoteMetaSchema>;

export interface SelectionQuoteItem {
  id: string;
  text: string;
  sourceKind: SelectionQuoteSourceKind;
  path?: string;
  pptxElement?: PptxElementQuoteMeta;
  webElement?: WebElementQuoteMeta;
  diffComment?: DiffCommentQuoteMeta;
}

export const SelectionQuotePayloadSchema = z.object({
  text: z.string().min(1).max(MAX_SELECTION_QUOTE_CHARS),
  sourceKind: z.enum(SELECTION_QUOTE_SOURCE_KINDS),
  path: z.string().min(1).optional(),
  pptxElement: PptxElementQuoteMetaSchema.optional(),
  webElement: WebElementQuoteMetaSchema.optional(),
  diffComment: DiffCommentQuoteMetaSchema.optional(),
});

export type SelectionQuotePayload = z.infer<typeof SelectionQuotePayloadSchema>;

const SelectionQuoteListSchema = z
  .array(SelectionQuotePayloadSchema)
  .min(1)
  .max(MAX_SELECTION_QUOTES_PER_TURN);

const QUOTE_BLOCK_PATTERN =
  /(?:\r?\n\r?\n)?```pamu-quote\r?\n([\s\S]*?)\r?\n```\s*$/;

// Appends structured quoted excerpts as a trailing fenced JSON block so auto-titles keep the user prompt prefix.
export function serializePromptWithQuotes(
  visiblePrompt: string,
  quotes: readonly SelectionQuoteItem[],
): string {
  if (quotes.length === 0) return visiblePrompt;
  const payload: SelectionQuotePayload[] = quotes.map((quote) => ({
    text: quote.text,
    sourceKind: quote.sourceKind,
    ...(quote.path?.trim() ? { path: quote.path.trim() } : {}),
    ...(quote.pptxElement ? { pptxElement: quote.pptxElement } : {}),
    ...(quote.webElement ? { webElement: quote.webElement } : {}),
    ...(quote.diffComment ? { diffComment: quote.diffComment } : {}),
  }));
  const block = `\`\`\`pamu-quote\n${JSON.stringify(payload)}\n\`\`\``;
  const trimmedPrompt = visiblePrompt.trim();
  return trimmedPrompt.length > 0 ? `${trimmedPrompt}\n\n${block}` : block;
}

// Parses and Zod-validates any trailing `pamu-quote` block without unsafe casts.
export function parsePromptSelectionQuotes(rawPrompt: string): {
  visiblePrompt: string;
  quotes: SelectionQuotePayload[];
} {
  const match = QUOTE_BLOCK_PATTERN.exec(rawPrompt);
  if (!match?.[1]) {
    return { visiblePrompt: rawPrompt, quotes: [] };
  }
  try {
    const parsed: unknown = JSON.parse(match[1]);
    const validated = SelectionQuoteListSchema.safeParse(parsed);
    if (!validated.success) {
      return { visiblePrompt: rawPrompt, quotes: [] };
    }
    const visiblePrompt = rawPrompt.slice(0, match.index).trimEnd();
    return { visiblePrompt, quotes: validated.data };
  } catch {
    return { visiblePrompt: rawPrompt, quotes: [] };
  }
}

// Computes total character length across a list of selection quotes.
export function totalSelectionQuoteChars(
  quotes: readonly Pick<SelectionQuoteItem, "text">[],
): number {
  let total = 0;
  for (const quote of quotes) {
    total += quote.text.length;
  }
  return total;
}

// Derives a concise single-line right-pane tab title from prompt or quoted excerpt text.
export function formatSideChatTabTitle(
  sourceText: string,
  fallback: string,
  maxChars = 24,
): string {
  const collapsed = sourceText.replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback;
  return collapsed.length > maxChars
    ? `${collapsed.slice(0, maxChars - 1)}…`
    : collapsed;
}

// Computes the deterministic deduplication key for one quote, PPTX, or web-element candidate.
export function selectionQuoteDedupeKey(
  quote: Pick<
    SelectionQuoteItem,
    | "sourceKind"
    | "path"
    | "text"
    | "pptxElement"
    | "webElement"
    | "diffComment"
  >,
): string {
  if (quote.sourceKind === "pptx" && quote.pptxElement) {
    const el = quote.pptxElement;
    return [
      "pptx",
      quote.path ?? "",
      el.slidePart,
      el.nodeId,
      el.rowIndex ?? "",
      el.cellIndex ?? "",
    ].join("\0");
  }
  if (quote.sourceKind === "web" && quote.webElement) {
    return ["web", quote.webElement.pageUrl, quote.webElement.selector].join(
      "\0",
    );
  }
  if (quote.sourceKind === "diff" && quote.diffComment) {
    const dc = quote.diffComment;
    return [
      "diff",
      quote.path ?? "",
      dc.side,
      dc.startLine,
      dc.endLine,
      dc.comment,
    ].join("\0");
  }
  return `${quote.sourceKind}\0${quote.path ?? ""}\0${quote.text}`;
}

export type AppendSelectionQuoteResult =
  | { ok: true; quotes: SelectionQuoteItem[]; duplicate: boolean }
  | { ok: false; reason: "single_limit" | "total_limit" | "count_limit" };

// Pure bounded appender enforcing single-quote length, total length, quote count, and PPTX in-place updates.
export function appendBoundedSelectionQuote(
  current: readonly SelectionQuoteItem[],
  candidate: SelectionQuoteItem,
): AppendSelectionQuoteResult {
  if (candidate.text.length > MAX_SELECTION_QUOTE_CHARS) {
    return { ok: false, reason: "single_limit" };
  }
  const key = selectionQuoteDedupeKey(candidate);
  const existingIndex = current.findIndex(
    (item) => selectionQuoteDedupeKey(item) === key,
  );
  if (existingIndex >= 0) {
    if (candidate.sourceKind === "pptx" || candidate.sourceKind === "web") {
      const existing = current[existingIndex];
      const nextTotal =
        totalSelectionQuoteChars(current) -
        (existing?.text.length ?? 0) +
        candidate.text.length;
      if (nextTotal > MAX_SELECTION_QUOTES_TOTAL_CHARS) {
        return { ok: false, reason: "total_limit" };
      }
      const updated = current.map((item, idx) =>
        idx === existingIndex ? { ...candidate, id: item.id } : item,
      );
      return { ok: true, quotes: updated, duplicate: true };
    }
    return { ok: true, quotes: [...current], duplicate: true };
  }
  if (current.length >= MAX_SELECTION_QUOTES_PER_TURN) {
    return { ok: false, reason: "count_limit" };
  }
  if (
    totalSelectionQuoteChars(current) + candidate.text.length >
    MAX_SELECTION_QUOTES_TOTAL_CHARS
  ) {
    return { ok: false, reason: "total_limit" };
  }
  return { ok: true, quotes: [...current, candidate], duplicate: false };
}

// Formats a raw user prompt into a clean single-line preview without leaking `pamu-quote` JSON fences.
export function formatPromptSelectionPreview(
  rawPrompt: string,
  mode: "compact" | "first-line",
): string {
  const normalize = (value: string): string => {
    if (mode === "compact") return value.replace(/\s+/g, " ").trim();
    for (const line of value.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) return trimmed;
    }
    return "";
  };
  const parsed = parsePromptSelectionQuotes(rawPrompt);
  const visible = normalize(parsed.visiblePrompt);
  if (visible) return visible;
  const firstQuote = parsed.quotes[0];
  if (!firstQuote) return "";
  if (firstQuote.sourceKind === "pptx" && firstQuote.pptxElement?.comment) {
    return normalize(firstQuote.pptxElement.comment);
  }
  if (firstQuote.sourceKind === "web" && firstQuote.webElement) {
    return `<${firstQuote.webElement.tagName}> ${firstQuote.webElement.selector}`;
  }
  return normalize(firstQuote.text);
}
