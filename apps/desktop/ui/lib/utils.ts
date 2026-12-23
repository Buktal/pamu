/**
 * Shared renderer utilities: re-exports `cn` for shadcn CLI aliases (`components.json`),
 * UTF-8 byte length measurement, and immutable key-ordered LRU record helper.
 */
export { cn } from "cn";

/** Shared LRU upper bound for per-thread renderer caches (projections, scroll positions, send errors, submit guards). */
export const MAX_CACHED_THREADS = 20;

/** Unified wide content axis (1152px) shared across formal thread timeline, banners, docks, and composer trays. */
export const THREAD_CONTENT_AXIS_CLASS = "mx-auto w-full max-w-6xl";

const utf8Encoder = new TextEncoder();

// Returns the exact UTF-8 byte length of a JavaScript string without mutating input.
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

// Updates an immutable key-ordered LRU record while keeping an optional protected key resident.
export function upsertLruRecord<T>(
  record: Readonly<Record<string, T>>,
  order: readonly string[],
  key: string,
  value: NoInfer<T>,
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
