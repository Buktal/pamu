/**
 * Shared fuzzy matching and relevance-ranking primitive powered by `@leeoniya/ufuzzy`.
 * Supports Unicode/CJK terms, case-insensitive ASCII subsequences, multi-token queries,
 * multiline text, astral Unicode/emoji, and leading `-` tokens with strictly linear-time
 * matching (zero catastrophic backtracking).
 */
import uFuzzy from "@leeoniya/ufuzzy";

const MAX_OUT_OF_ORDER_TERMS = 4;
const INFO_RANKING_THRESHOLD = 1_000;
const HAS_SURROGATE_RE = /[\uD800-\uDFFF]/;

// Keep `intraIns: 0` so `@leeoniya/ufuzzy` regexes remain strictly linear-time with zero ReDoS risk.
const UNICODE_FUZZY_MATCHER = new uFuzzy({
  unicode: true,
  interSplit: "[^\\p{L}\\p{N}]+",
  interChars: ".",
  intraChars: "[\\p{L}\\p{N}_\\-./]",
  intraMode: 0,
  intraIns: 0,
});

export interface FuzzyFilterMatch<T> {
  item: T;
  ranges: number[] | null;
}

// Replaces CR/LF with spaces 1-for-1 so multiline text matches across breaks without shifting range offsets.
function normalizeLineBreaks(text: string): string {
  return text.includes("\n") || text.includes("\r")
    ? text.replace(/[\r\n]/g, " ")
    : text;
}

// Merges adjacent single-code-unit match indices into compact `[start, end, ...]` highlight pairs.
function collapseMatchedIndices(indices: readonly number[]): number[] {
  const ranges: number[] = [];
  for (const index of indices) {
    const prevEnd = ranges[ranges.length - 1];
    if (prevEnd !== undefined && prevEnd === index) {
      ranges[ranges.length - 1] = index + 1;
    } else {
      ranges.push(index, index + 1);
    }
  }
  return ranges;
}

// Matches a single term as a case-insensitive subsequence inside a single whitespace-delimited token
// in linear O(|text|) time, returning its tightest-span score and highlight ranges or null when absent.
function matchTightestSubsequence(
  text: string,
  term: string,
): { span: number; start: number; ranges: number[] | null } | null {
  const lowerTerm = term.toLowerCase();
  if (lowerTerm.length === 0) return null;
  const fullLower = text.toLowerCase();
  const offsetsSafe = fullLower.length === text.length;

  let best: { span: number; start: number; ranges: number[] | null } | null =
    null;
  let cursor = 0;
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
    const tokenStart = cursor;
    while (cursor < text.length && !/\s/.test(text.charAt(cursor))) cursor += 1;
    const tokenLen = cursor - tokenStart;
    if (tokenLen < lowerTerm.length) continue;

    const lowerToken = text.slice(tokenStart, cursor).toLowerCase();
    let termIdx = 0;
    let end = -1;
    for (let i = 0; i < lowerToken.length; i += 1) {
      if (lowerToken.charCodeAt(i) === lowerTerm.charCodeAt(termIdx)) {
        termIdx += 1;
        if (termIdx === lowerTerm.length) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) continue;

    // Backward tightening pass finds the minimal-width window ending at `end` within this token.
    const matched: number[] = new Array(lowerTerm.length);
    termIdx = lowerTerm.length - 1;
    for (let i = end - 1; i >= 0; i -= 1) {
      if (lowerToken.charCodeAt(i) === lowerTerm.charCodeAt(termIdx)) {
        matched[termIdx] = tokenStart + i;
        termIdx -= 1;
        if (termIdx < 0) break;
      }
    }
    const start = matched[0] ?? tokenStart;
    const span = tokenStart + end - start;
    if (
      !best ||
      span < best.span ||
      (span === best.span && start < best.start)
    ) {
      best = {
        span,
        start,
        ranges:
          offsetsSafe && lowerToken.length === tokenLen
            ? collapseMatchedIndices(matched)
            : null,
      };
    }
  }
  return best;
}

// Performs linear case-insensitive literal-token matching for punctuation-only or astral/emoji queries.
function matchLiteralTokens<T>(
  items: readonly T[],
  haystack: readonly string[],
  rawQuery: string,
): FuzzyFilterMatch<T>[] {
  const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const matches: FuzzyFilterMatch<T>[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const rawText = haystack[index];
    const item = items[index];
    if (rawText === undefined || item === undefined) continue;
    const lowerText = rawText.toLowerCase();
    const collected: Array<[number, number]> = [];
    let allFound = true;
    for (const token of tokens) {
      const hit = lowerText.indexOf(token);
      if (hit === -1) {
        allFound = false;
        break;
      }
      collected.push([hit, hit + token.length]);
    }
    if (!allFound) continue;
    const ranges =
      lowerText.length === rawText.length
        ? collected.sort((a, b) => a[0] - b[0]).flat()
        : null;
    matches.push({ item, ranges });
  }
  return matches;
}

// Stably promotes literal substring matches ahead of token-only matches when punctuation is significant.
function boostLiteralMatches<T>(
  matches: FuzzyFilterMatch<T>[],
  haystackByItem: ReadonlyMap<T, string>,
  lowerQuery: string,
): FuzzyFilterMatch<T>[] {
  const exact: FuzzyFilterMatch<T>[] = [];
  const rest: FuzzyFilterMatch<T>[] = [];
  for (const entry of matches) {
    const text = haystackByItem.get(entry.item);
    if (text?.includes(lowerQuery)) {
      exact.push(entry);
    } else {
      rest.push(entry);
    }
  }
  return exact.length > 0 && rest.length > 0 ? [...exact, ...rest] : matches;
}

// Extracts ordered `FuzzyFilterMatch` entries from a `@leeoniya/ufuzzy` search result.
function collectUFuzzyMatches<T>(
  items: readonly T[],
  idxs: number[] | null,
  info: uFuzzy.Info | null,
  order: number[] | null,
): { matches: FuzzyFilterMatch<T>[]; matchedIndices: Set<number> } {
  const matches: FuzzyFilterMatch<T>[] = [];
  const matchedIndices = new Set<number>();
  if (!idxs || idxs.length === 0) {
    return { matches, matchedIndices };
  }
  if (info && order) {
    for (const orderIndex of order) {
      const haystackIndex = info.idx[orderIndex];
      const item =
        haystackIndex !== undefined ? items[haystackIndex] : undefined;
      if (item !== undefined && haystackIndex !== undefined) {
        matchedIndices.add(haystackIndex);
        matches.push({ item, ranges: info.ranges[orderIndex] ?? null });
      }
    }
    return { matches, matchedIndices };
  }
  for (const haystackIndex of idxs) {
    const item = items[haystackIndex];
    if (item !== undefined) {
      matchedIndices.add(haystackIndex);
      matches.push({ item, ranges: null });
    }
  }
  return { matches, matchedIndices };
}

// Filters and ranks items using linear-time `@leeoniya/ufuzzy` plus tightest-span subsequence fallback.
export function fuzzyFilterWithHighlights<T>(
  items: readonly T[],
  rawQuery: string,
  getSearchText: (item: T) => string,
): FuzzyFilterMatch<T>[] {
  const query = rawQuery.trim();
  if (query.length === 0) {
    return items.map((item) => ({ item, ranges: null }));
  }

  const haystack = items.map((item) =>
    normalizeLineBreaks(getSearchText(item)),
  );
  const terms = HAS_SURROGATE_RE.test(query)
    ? []
    : UNICODE_FUZZY_MATCHER.split(query);
  if (terms.length === 0) {
    return matchLiteralTokens(items, haystack, query);
  }

  // Joining split positive terms prevents leading `-` / `--` queries from triggering uFuzzy negation.
  const positiveQuery = terms.join(" ");
  const [idxs, info, order] = UNICODE_FUZZY_MATCHER.search(
    haystack,
    positiveQuery,
    MAX_OUT_OF_ORDER_TERMS,
    INFO_RANKING_THRESHOLD,
  );
  const { matches, matchedIndices } = collectUFuzzyMatches(
    items,
    idxs,
    info,
    order,
  );

  // For single-term queries, supplement unmatched items via linear O(|text|) tightest-span subsequence matching.
  const firstTerm = terms[0];
  if (terms.length === 1 && firstTerm && firstTerm.length >= 2) {
    const supplements: Array<{
      item: T;
      span: number;
      start: number;
      ranges: number[] | null;
    }> = [];
    for (let index = 0; index < items.length; index += 1) {
      if (matchedIndices.has(index)) continue;
      const text = haystack[index];
      const item = items[index];
      if (text === undefined || item === undefined) continue;
      const hit = matchTightestSubsequence(text, firstTerm);
      if (hit) {
        supplements.push({ item, ...hit });
      }
    }
    supplements.sort((a, b) => a.span - b.span || a.start - b.start);
    for (const entry of supplements) {
      matches.push({ item: entry.item, ranges: entry.ranges });
    }
  }

  const lowerQuery = query.toLowerCase();
  if (lowerQuery !== positiveQuery.toLowerCase() && matches.length > 1) {
    const lowerByItem = new Map<T, string>();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const text = haystack[i];
      if (item !== undefined && text !== undefined) {
        lowerByItem.set(item, text.toLowerCase());
      }
    }
    return boostLiteralMatches(matches, lowerByItem, lowerQuery);
  }
  return matches;
}

// Filters and ranks items by relevance against `rawQuery` using the shared `@leeoniya/ufuzzy` matcher.
export function fuzzyFilter<T>(
  items: readonly T[],
  rawQuery: string,
  getSearchText: (item: T) => string,
): T[] {
  return fuzzyFilterWithHighlights(items, rawQuery, getSearchText).map(
    (entry) => entry.item,
  );
}

// Tests whether a single searchable text corpus matches `rawQuery` under the shared fuzzy matcher.
export function fuzzyMatchText(text: string, rawQuery: string): boolean {
  const query = rawQuery.trim();
  if (query.length === 0) return true;
  return fuzzyFilter([text], query, (value) => value).length > 0;
}
