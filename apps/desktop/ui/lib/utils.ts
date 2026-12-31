/**
 * Shared renderer utilities: re-exports `cn` for shadcn CLI aliases (`components.json`),
 * UTF-8 byte length measurement, and immutable key-ordered LRU record helper.
 */
export { cn } from "cn";

/** Shared LRU upper bound for per-thread renderer caches (projections, scroll positions, send errors, submit guards). */
export const MAX_CACHED_THREADS = 20;

// Checks whether a thread can accept new user turns (not archived, provider intact, execution root present).
export function isThreadWritable(thread: {
  archivedAt: number | null;
  instanceDeleted?: boolean;
  executionRootAvailable: boolean;
}): boolean {
  return (
    thread.archivedAt === null &&
    !thread.instanceDeleted &&
    thread.executionRootAvailable
  );
}

/** Unified wide content axis (1152px) shared across formal thread timeline, banners, docks, and composer trays. */
export const THREAD_CONTENT_AXIS_CLASS = "mx-auto w-full max-w-6xl";

const utf8Encoder = new TextEncoder();

// Returns the exact UTF-8 byte length of a JavaScript string without mutating input.
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

// Generates a collision-resistant client ID via `crypto.randomUUID`, falling back in non-secure contexts.
export function createClientId(fallbackPrefix = "id"): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${fallbackPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Returns whether `key` is shielded from LRU eviction by a single key or key set.
function isProtectedLruKey(
  key: string,
  protectedKey: string | ReadonlySet<string> | null,
): boolean {
  if (protectedKey === null) return false;
  return typeof protectedKey === "string"
    ? key === protectedKey
    : protectedKey.has(key);
}

// Updates an immutable key-ordered LRU record while keeping optional protected key(s) resident.
export function upsertLruRecord<T>(
  record: Readonly<Record<string, T>>,
  order: readonly string[],
  key: string,
  value: NoInfer<T>,
  protectedKey: string | ReadonlySet<string> | null,
  maxEntries: number,
): { record: Record<string, T>; order: string[] } {
  const nextRecord: Record<string, T> = { ...record, [key]: value };
  const nextOrder = order.filter((entry) => entry !== key);
  nextOrder.push(key);

  while (nextOrder.length > maxEntries) {
    const victimIndex = nextOrder.findIndex(
      (entry) => !isProtectedLruKey(entry, protectedKey),
    );
    if (victimIndex === -1) break;
    const [victim] = nextOrder.splice(victimIndex, 1);
    if (victim !== undefined) {
      delete nextRecord[victim];
    }
  }

  return { record: nextRecord, order: nextOrder };
}

// Sets or deletes an entry inside an immutable order-preserving LRU record without caller-side key scans.
export function setBoundedRecordEntry<T>(
  record: Readonly<Record<string, T>>,
  order: readonly string[],
  key: string,
  value: NoInfer<T> | undefined,
  protectedKey: string | ReadonlySet<string> | null,
  maxEntries: number,
): { record: Record<string, T>; order: string[] } {
  if (value === undefined) {
    if (!(key in record)) {
      return { record: { ...record }, order: [...order] };
    }
    const nextRecord: Record<string, T> = { ...record };
    delete nextRecord[key];
    return {
      record: nextRecord,
      order: order.filter((entry) => entry !== key),
    };
  }
  return upsertLruRecord(record, order, key, value, protectedKey, maxEntries);
}
