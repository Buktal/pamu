/**
 * Shared renderer utilities: single class-name merge exit (`cn`), UTF-8 byte length measurement,
 * and bounded LRU cache helpers.
 */
import { createCn } from "cn/config";

// Registers Pamu's semantic text-ui-* scale under font-size so cn() never strips size utilities beside text-* colors.
export const cn = createCn({
  extend: {
    classGroups: {
      "font-size": [
        {
          "text-ui": ["xs", "sm", "control", "base", "reading", "lg", "xl"],
        },
      ],
    },
  },
});

/** Shared LRU upper bound for per-thread renderer caches (projections, scroll positions, send errors, submit guards). */
export const MAX_CACHED_THREADS = 20;

const utf8Encoder = new TextEncoder();

// Returns the exact UTF-8 byte length of a JavaScript string without mutating input.
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

// Writes one key-value pair into a Map with LRU recency refresh and bounded capacity eviction.
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  // Map preserves insertion order; delete-then-set moves key to the most-recent tail.
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

// Updates an immutable key-ordered LRU record while keeping an optional protected key resident.
export function upsertLruRecord<T>(
  record: Record<string, T>,
  order: string[],
  key: string,
  value: T,
  protectedKey: string | null,
  maxEntries: number,
): { record: Record<string, T>; order: string[] } {
  const nextRecord: Record<string, T> = { ...record, [key]: value };
  const nextOrder = order.filter((entry) => entry !== key);
  nextOrder.push(key);

  while (nextOrder.length > maxEntries) {
    const victimIndex = nextOrder.findIndex((entry) => entry !== protectedKey);
    if (victimIndex === -1) break;
    const [victim] = nextOrder.splice(victimIndex, 1);
    if (victim !== undefined) {
      delete nextRecord[victim];
    }
  }

  return { record: nextRecord, order: nextOrder };
}
