/**
 * Bounded LRU row-height cache for the virtualized conversation timeline.
 * Preserves measured row heights for unmounted items across thread switches and re-renders.
 */
import { LRUCache } from "lru-cache";

/** Fallback height estimate in pixels before a per-turn timeline row is measured in the DOM. */
export const DEFAULT_ROW_HEIGHT_ESTIMATE_PX = 180;

/** Maximum number of measured per-turn row heights retained in memory to bound long-session RAM usage. */
export const MAX_ROW_HEIGHT_CACHE_ENTRIES = 4000;

/**
 * Pure LRU cache mapping globally unique per-turn timeline row keys (`turnId`) to measured pixel heights.
 * Evicts the least recently updated entry when exceeding MAX_ROW_HEIGHT_CACHE_ENTRIES.
 */
export class TimelineRowHeightCache {
  private readonly sizes: LRUCache<string, number>;
  private typographyKey: string | null = null;

  constructor(maxEntries: number = MAX_ROW_HEIGHT_CACHE_ENTRIES) {
    this.sizes = new LRUCache({ max: Math.max(1, maxEntries) });
  }

  // Tracks the active UI/code typography key, clearing cached row heights when typography changes.
  syncTypographyKey(key: string): boolean {
    if (this.typographyKey === null) {
      this.typographyKey = key;
      return false;
    }
    if (this.typographyKey === key) return false;
    this.typographyKey = key;
    this.sizes.clear();
    return true;
  }

  // Returns the current number of cached row height measurements.
  get size(): number {
    return this.sizes.size;
  }

  // Records a measured height for key, refreshing its recency and enforcing the upper bound.
  set(key: string, heightPx: number): void {
    if (!Number.isFinite(heightPx) || heightPx <= 0) return;
    this.sizes.set(key, heightPx);
  }

  // Reads a previously measured row height without altering fallback behavior.
  get(key: string): number | undefined {
    return this.sizes.peek(key);
  }

  // Returns the measured height for key or falls back to the estimated pixel height.
  estimate(
    key: string | undefined,
    fallbackPx: number = DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  ): number {
    if (key === undefined) return fallbackPx;
    return this.sizes.peek(key) ?? fallbackPx;
  }

  // Clears all cached measurements when viewport width or font scale changes materially.
  clear(): void {
    this.sizes.clear();
  }
}

/** Shared bounded row-height cache across threads so returning to a tall thread restores scrollTop without clamping. */
export const timelineRowHeightCache = new TimelineRowHeightCache(
  MAX_ROW_HEIGHT_CACHE_ENTRIES,
);
