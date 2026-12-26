/**
 * Tolerant parser for inline assistant directives (such as `::code-comment{...}`).
 * Protects Markdown fenced/inline code spans from false matches and hides unclosed
 * trailing directive prefixes during streaming so raw protocol markup never flashes.
 */

export interface ParsedAssistantDirective {
  start: number;
  end: number;
  name: string;
  raw: string;
  parameters: Readonly<Record<string, string>> | null;
}

export type AssistantTextRange = readonly [start: number, end: number];

interface DirectiveQuoteState {
  open: string;
  close: string;
}

export const CODE_COMMENT_DIRECTIVE_NAME = "code-comment";

// Escapes special regular-expression characters in a literal directive name.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Builds a tolerant start pattern accepting 1 to 3 leading colons without splitting longer runs.
function createDirectiveStartPattern(directiveName: string): RegExp {
  return new RegExp(`(?<!:):{1,3}${escapeRegExp(directiveName)}\\s*\\{`, "g");
}

// Resolves matching opening and closing ASCII or Chinese smart quote delimiters.
function getQuoteState(
  character: string | undefined,
): DirectiveQuoteState | null {
  if (character === '"' || character === "'") {
    return { open: character, close: character };
  }
  if (character === "“") return { open: character, close: "”" };
  if (character === "‘") return { open: character, close: "’" };
  return null;
}

// Rejects mismatched smart quotes spanning past a newline so broken directives never swallow prose.
function breaksSmartQuotedValue(
  quote: DirectiveQuoteState,
  character: string | undefined,
): boolean {
  return quote.open !== quote.close && character === "\n";
}

// Finds the closing `}` brace matching `openBraceIndex` while respecting quotes and backslash escapes.
function findClosingBrace(content: string, openBraceIndex: number): number {
  let quote: DirectiveQuoteState | null = null;
  let escaped = false;
  for (let index = openBraceIndex + 1; index < content.length; index += 1) {
    const ch = content[index];
    if (quote !== null) {
      if (breaksSmartQuotedValue(quote, ch)) return -1;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote.close) quote = null;
      continue;
    }
    const nextQuote = getQuoteState(ch);
    if (nextQuote) quote = nextQuote;
    else if (ch === "}") return index;
  }
  return -1;
}

// Parses one quoted directive attribute value while preserving Windows path backslashes.
function parseQuotedValue(
  source: string,
  start: number,
  quote: DirectiveQuoteState,
): { nextIndex: number; value: string } | null {
  let value = "";
  for (let index = start + 1; index < source.length; index += 1) {
    const ch = source[index] ?? "";
    if (ch === quote.close) return { nextIndex: index + 1, value };
    if (ch !== "\\" || index + 1 >= source.length) {
      value += ch;
      continue;
    }
    const escaped = source[index + 1] ?? "";
    if (escaped === quote.open || escaped === quote.close || escaped === "\\") {
      value += escaped;
    } else {
      value += `\\${escaped}`;
    }
    index += 1;
  }
  return null;
}

// Parses `key=value` pairs inside one directive body.
function parseDirectiveParameters(
  source: string,
): Record<string, string> | null {
  const params: Record<string, string> = {};
  let index = 0;
  while (index < source.length) {
    while (index < source.length && /[\s,]/.test(source[index] ?? "")) {
      index += 1;
    }
    if (index >= source.length) return params;
    const nameMatch = /^[a-zA-Z_][a-zA-Z\d_-]*/.exec(source.slice(index));
    if (!nameMatch) return null;
    const name = nameMatch[0];
    index += name.length;
    while (index < source.length && /\s/.test(source[index] ?? "")) index += 1;
    if (source[index] !== "=") return null;
    index += 1;
    while (index < source.length && /\s/.test(source[index] ?? "")) index += 1;
    if (index >= source.length) return null;
    const quote = getQuoteState(source[index]);
    let value: string;
    if (quote) {
      const parsed = parseQuotedValue(source, index, quote);
      if (!parsed) return null;
      value = parsed.value;
      index = parsed.nextIndex;
    } else {
      const valueStart = index;
      while (index < source.length && !/[\s,]/.test(source[index] ?? "")) {
        index += 1;
      }
      value = source.slice(valueStart, index);
      if (!value) return null;
    }
    if (index < source.length && !/[\s,]/.test(source[index] ?? "")) {
      return null;
    }
    params[name] = value;
  }
  return params;
}

// Extracts all complete matching directives in `content`.
export function extractAssistantDirectives(
  content: string,
  directiveName: string,
): ParsedAssistantDirective[] {
  if (!content.trim() || !directiveName.trim()) return [];
  const pattern = createDirectiveStartPattern(directiveName);
  const results: ParsedAssistantDirective[] = [];
  let consumedUntil = 0;
  for (const match of content.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start < consumedUntil) continue;
    const openBraceIndex = start + (match[0]?.lastIndexOf("{") ?? -1);
    if (openBraceIndex < start) continue;
    const closeBraceIndex = findClosingBrace(content, openBraceIndex);
    if (closeBraceIndex < 0) continue;
    const end = closeBraceIndex + 1;
    consumedUntil = end;
    results.push({
      start,
      end,
      name: directiveName,
      raw: content.slice(start, end),
      parameters: parseDirectiveParameters(
        content.slice(openBraceIndex + 1, closeBraceIndex),
      ),
    });
  }
  return results;
}

// Merges overlapping text index intervals into sorted disjoint ranges.
function mergeRanges(ranges: AssistantTextRange[]): AssistantTextRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// Identifies Markdown fenced code blocks, HTML code/pre tags, and inline code spans.
export function findMarkdownCodeRanges(content: string): AssistantTextRange[] {
  const ranges: Array<[number, number]> = [];
  const fenced: Array<[number, number]> = [];
  let fence: { ch: "`" | "~"; len: number; start: number } | null = null;
  let lineStart = 0;
  while (lineStart < content.length) {
    const nl = content.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? content.length : nl + 1;
    const line = content.slice(lineStart, nl < 0 ? content.length : nl);
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) {
        fence = {
          ch: marker[0] as "`" | "~",
          len: marker.length,
          start: lineStart,
        };
      } else if (marker[0] === fence.ch && marker.length >= fence.len) {
        fenced.push([fence.start, lineEnd]);
        fence = null;
      }
    }
    lineStart = lineEnd;
  }
  if (fence) fenced.push([fence.start, content.length]);
  ranges.push(...fenced);
  for (const m of content.matchAll(
    /<(code|pre)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi,
  )) {
    const start = m.index ?? 0;
    ranges.push([start, start + (m[0]?.length ?? 0)]);
  }
  const inFence = (idx: number) =>
    fenced.some(([start, end]) => idx >= start && idx < end);
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== "`" || inFence(i)) continue;
    let len = 1;
    while (content[i + len] === "`") len += 1;
    const close = content.indexOf("`".repeat(len), i + len);
    if (close < 0 || inFence(close)) {
      i += len - 1;
      continue;
    }
    ranges.push([i, close + len]);
    i = close + len - 1;
  }
  return mergeRanges(ranges);
}

// Checks whether two half-open character ranges overlap.
export function overlapsAssistantTextRanges(
  start: number,
  end: number,
  ranges: readonly AssistantTextRange[],
): boolean {
  return ranges.some(([rStart, rEnd]) => start < rEnd && end > rStart);
}

// Finds an unclosed trailing directive opening while streaming so partial markup stays hidden.
export function findUnclosedDirectiveStart(
  content: string,
  directiveName: string,
  protectedRanges: readonly AssistantTextRange[],
): number | null {
  const pattern = createDirectiveStartPattern(directiveName);
  let unclosedStart: number | null = null;
  for (const match of content.matchAll(pattern)) {
    const start = match.index ?? 0;
    const openBraceIndex = start + (match[0]?.lastIndexOf("{") ?? -1);
    if (
      openBraceIndex < start ||
      overlapsAssistantTextRanges(start, openBraceIndex + 1, protectedRanges)
    ) {
      continue;
    }
    if (findClosingBrace(content, openBraceIndex) >= 0) continue;
    const prefix = content.slice(openBraceIndex + 1);
    let quote: DirectiveQuoteState | null = null;
    let escaped = false;
    let broken = false;
    for (const ch of prefix) {
      if (quote !== null) {
        if (breaksSmartQuotedValue(quote, ch)) {
          broken = true;
          break;
        }
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === quote.close) quote = null;
      } else {
        quote = getQuoteState(ch);
      }
    }
    if (
      !broken &&
      (parseDirectiveParameters(prefix) !== null ||
        quote !== null ||
        /(?:^|[\s,])[a-zA-Z_][a-zA-Z\d_-]*\s*(?:=\s*)?$/.test(prefix))
    ) {
      unclosedStart = start;
    }
  }
  return unclosedStart;
}

// Detects a partial trailing `:code-comment` prefix at the end of a streaming message.
export function findDirectivePrefixStart(
  content: string,
  directiveName: string,
  protectedRanges: readonly AssistantTextRange[],
): number | null {
  const minSingleLen = ":code-".length;
  for (let i = content.length - 1; i >= 0; i -= 1) {
    if (content[i] !== ":" || content[i - 1] === ":") continue;
    if (overlapsAssistantTextRanges(i, i + 1, protectedRanges)) continue;
    const suffix = content.slice(i);
    for (const prefix of [
      `:::${directiveName}`,
      `::${directiveName}`,
      `:${directiveName}`,
    ]) {
      if (prefix.startsWith(`:${directiveName}`) && !prefix.startsWith("::")) {
        if (suffix.length < minSingleLen) continue;
      }
      if (
        prefix.startsWith(suffix) ||
        (suffix.startsWith(prefix) && /^\s*$/.test(suffix.slice(prefix.length)))
      ) {
        return i;
      }
    }
  }
  return null;
}
