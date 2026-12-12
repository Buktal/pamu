/**
 * Guards shared renderer utilities: cn(), extractErrorMessage(), and bounded LRU Map/Record eviction.
 */
import { describe, expect, test } from "bun:test";
import { CommandFailure } from "@/agent/errors";
import i18n, { extractErrorMessage } from "@/i18n";
import {
  cn,
  debounce,
  MAX_CACHED_THREADS,
  setBoundedMapEntry,
  upsertLruRecord,
} from "@/lib/utils";

describe("cn", () => {
  test("merges conditional classes", () => {
    expect(cn("a", false, undefined, "c")).toBe("a c");
  });

  test("keeps the last conflicting utility", () => {
    expect(cn("px-2", "px-4")).toBe("px-4");
  });

  test("preserves text-ui-* font sizes alongside text-* color tokens", () => {
    expect(cn("text-ui-lg", "text-foreground")).toBe(
      "text-ui-lg text-foreground",
    );
    expect(cn("text-muted-foreground", "text-ui-sm")).toBe(
      "text-muted-foreground text-ui-sm",
    );
    expect(cn("text-ui-sm", "text-ui-xl")).toBe("text-ui-xl");
  });
});

describe("extractErrorMessage and bounded LRU helpers", () => {
  test("extracts trimmed messages from strings, Error objects, and structured CommandFailure objects", async () => {
    expect(extractErrorMessage("  boom  ")).toBe("boom");
    expect(extractErrorMessage(new Error("failure"))).toBe("failure");
    await i18n.changeLanguage("en-US");
    expect(
      extractErrorMessage(
        new CommandFailure({
          code: "git_write_lease_busy",
          errorId: "550e8400-e29b-41d4-a716-446655440000",
          message: "fallback",
        }),
      ),
    ).toContain("Pamu Error ID: 550e8400-e29b-41d4-a716-446655440000");
    await i18n.changeLanguage("zh-CN");
    expect(extractErrorMessage("   ")).toBeNull();
    expect(extractErrorMessage(null)).toBeNull();
  });

  test("enforces exact cap and LRU eviction on Maps and records while protecting active key", () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, "a", 1, 2);
    setBoundedMapEntry(map, "b", 2, 2);
    setBoundedMapEntry(map, "a", 10, 2);
    setBoundedMapEntry(map, "c", 3, 2);
    expect([...map.keys()]).toEqual(["a", "c"]);

    let record: Record<string, string> = {};
    let order: string[] = [];
    for (let i = 1; i <= MAX_CACHED_THREADS; i += 1) {
      ({ record, order } = upsertLruRecord(
        record,
        order,
        `t-${i}`,
        `err-${i}`,
        "t-1",
        MAX_CACHED_THREADS,
      ));
    }
    expect(Object.keys(record)).toHaveLength(MAX_CACHED_THREADS);

    // 21st entry must evict t-2 instead of the protected active thread t-1.
    ({ record, order } = upsertLruRecord(
      record,
      order,
      `t-${MAX_CACHED_THREADS + 1}`,
      "err-overflow",
      "t-1",
      MAX_CACHED_THREADS,
    ));
    expect(Object.keys(record)).toHaveLength(MAX_CACHED_THREADS);
    expect(record["t-1"]).toBe("err-1");
    expect(record["t-2"]).toBeUndefined();
    expect(record[`t-${MAX_CACHED_THREADS + 1}`]).toBe("err-overflow");
  });
});

describe("debounce", () => {
  test("coalesces rapid invocations and supports cancel()", async () => {
    const seen: string[] = [];
    const fn = debounce((value: string) => {
      seen.push(value);
    }, 25);

    fn("first");
    fn("second");
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(seen).toEqual(["second"]);

    fn("cancelled");
    fn.cancel();
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(seen).toEqual(["second"]);
  });
});
