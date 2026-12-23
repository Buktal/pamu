/**
 * Shared fuzzy matching and relevance-ranking primitive powered by `@leeoniya/ufuzzy`.
 * Supports Unicode/CJK terms, case-insensitive ASCII subsequences, multi-token queries,
 * and path-segment matching across command palettes, pickers, and settings filters.
 */
import uFuzzy from "@leeoniya/ufuzzy";

const MAX_OUT_OF_ORDER_TERMS = 4;
const INFO_RANKING_THRESHOLD = 1_000;

const UNICODE_FUZZY_MATCHER = new uFuzzy({
  unicode: true,
  interSplit: "[^\\p{L}\\p{N}]+",
  interChars: ".",
  intraChars: "[\\p{L}\\p{N}_\\-./]",
  intraIns: Number.POSITIVE_INFINITY,
});

export interface FuzzyFilterMatch<T> {
  item: T;
  ranges: number[] | null;
}

// Filters and ranks items using `@leeoniya/ufuzzy`, returning matched items with optional highlight ranges.
export function fuzzyFilterWithHighlights<T>(
  items: readonly T[],
  rawQuery: string,
  getSearchText: (item: T) => string,
): FuzzyFilterMatch<T>[] {
  const query = rawQuery.trim();
  if (query.length === 0) {
    return items.map((item) => ({ item, ranges: null }));
  }

  const haystack = items.map(getSearchText);
  if (UNICODE_FUZZY_MATCHER.split(query).length === 0) {
    const lowerQuery = query.toLowerCase();
    const matches: FuzzyFilterMatch<T>[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const text = haystack[index];
      if (text?.toLowerCase().includes(lowerQuery)) {
        const item = items[index];
        if (item !== undefined) {
          matches.push({ item, ranges: null });
        }
      }
    }
    return matches;
  }

  const [idxs, info, order] = UNICODE_FUZZY_MATCHER.search(
    haystack,
    query,
    MAX_OUT_OF_ORDER_TERMS,
    INFO_RANKING_THRESHOLD,
  );
  if (!idxs || idxs.length === 0) {
    return [];
  }

  const matches: FuzzyFilterMatch<T>[] = [];
  if (info && order) {
    for (const orderIndex of order) {
      const haystackIndex = info.idx[orderIndex];
      const item =
        haystackIndex !== undefined ? items[haystackIndex] : undefined;
      if (item !== undefined) {
        matches.push({
          item,
          ranges: info.ranges[orderIndex] ?? null,
        });
      }
    }
    return matches;
  }

  for (const haystackIndex of idxs) {
    const item = items[haystackIndex];
    if (item !== undefined) {
      matches.push({ item, ranges: null });
    }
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
