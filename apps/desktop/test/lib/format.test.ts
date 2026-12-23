/**
 * Unit tests covering shared renderer foundation helpers:
 * `formatByteSize`, `utf8ByteLength`, `extractPathBasename`, and `isModKeyPressed`.
 */
import { describe, expect, test } from "bun:test";
import { extractPathBasename } from "@/lib/executionRoot";
import { formatByteSize, formatRelativeTime } from "@/lib/format";
import { fuzzyFilter, fuzzyFilterWithHighlights } from "@/lib/fuzzyFilter";
import { isModKeyPressed } from "@/lib/shortcuts";
import { createCopyFeedbackController } from "@/lib/useCopyFeedback";
import { utf8ByteLength } from "@/lib/utils";

describe("formatByteSize", () => {
  test("formats default IEC binary tiers and guards zero, negative, and non-finite inputs", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(-128)).toBe("0 B");
    expect(formatByteSize(Number.NaN)).toBe("0 B");
    expect(formatByteSize(Number.POSITIVE_INFINITY)).toBe("0 B");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1024)).toBe("1.0 KiB");
    expect(formatByteSize(870.4 * 1024 * 1024)).toBe("870.4 MiB");
    expect(formatByteSize(1024 * 1024 * 1024)).toBe("1.00 GiB");
  });

  test("supports JEDEC download progress formatting, upper-tier capping, and per-tier decimal overrides", () => {
    const downloadOpts = {
      standard: "jedec" as const,
      minUnit: "K" as const,
      maxUnit: "M" as const,
      decimals: { K: 0, M: 1 },
      clampPositiveMinUnit: true,
    };
    expect(formatByteSize(0, downloadOpts)).toBe("0 KB");
    expect(formatByteSize(-50, downloadOpts)).toBe("0 KB");
    expect(formatByteSize(128, downloadOpts)).toBe("1 KB");
    expect(formatByteSize(512 * 1024, downloadOpts)).toBe("512 KB");
    expect(formatByteSize(12.5 * 1024 * 1024, downloadOpts)).toBe("12.5 MB");
    expect(formatByteSize(2 * 1024 * 1024 * 1024, downloadOpts)).toBe(
      "2048.0 MB",
    );

    // Attachment cap stays in MiB without promoting to GiB.
    expect(formatByteSize(2 * 1024 * 1024 * 1024, { maxUnit: "M" })).toBe(
      "2048.0 MiB",
    );

    // File preview precision displays two decimals for MiB.
    expect(formatByteSize(8 * 1024 * 1024, { decimals: { M: 2 } })).toBe(
      "8.00 MiB",
    );
  });
});

describe("utf8ByteLength", () => {
  test("computes exact UTF-8 byte counts across ASCII, CJK, and surrogate-pair emoji", () => {
    expect(utf8ByteLength("")).toBe(0);
    expect(utf8ByteLength("hello")).toBe(5);
    expect(utf8ByteLength("中文")).toBe(6);
    expect(utf8ByteLength("🚀")).toBe(4);
    expect(utf8ByteLength("a中🚀")).toBe(8);
  });
});

describe("extractPathBasename", () => {
  test("extracts leaf segment across POSIX and Windows separators and handles trailing slashes or roots", () => {
    expect(extractPathBasename("src/app.ts")).toBe("app.ts");
    expect(extractPathBasename("README.md")).toBe("README.md");
    expect(extractPathBasename("/Users/dev/project/")).toBe("project");
    expect(extractPathBasename("D:\\Project\\Alpha\\")).toBe("Alpha");
    expect(extractPathBasename("  D:\\OldRepos\\LegacyApp///  ")).toBe(
      "LegacyApp",
    );
    expect(extractPathBasename("/")).toBe("/");
    expect(extractPathBasename("")).toBe("");
  });
});

describe("isModKeyPressed", () => {
  test("requires exclusive Cmd on macOS and exclusive Ctrl on Windows/Linux", () => {
    expect(isModKeyPressed({ metaKey: true, ctrlKey: false }, "macos")).toBe(
      true,
    );
    expect(isModKeyPressed({ metaKey: false, ctrlKey: true }, "macos")).toBe(
      false,
    );
    expect(isModKeyPressed({ metaKey: true, ctrlKey: true }, "macos")).toBe(
      false,
    );
    expect(isModKeyPressed({ metaKey: false, ctrlKey: true }, "windows")).toBe(
      true,
    );
    expect(isModKeyPressed({ metaKey: false, ctrlKey: true }, "linux")).toBe(
      true,
    );
    expect(isModKeyPressed({ metaKey: true, ctrlKey: false }, "windows")).toBe(
      false,
    );
    expect(isModKeyPressed({ metaKey: true, ctrlKey: true }, "windows")).toBe(
      false,
    );
  });
});

describe("formatRelativeTime (Intl.RelativeTimeFormat)", () => {
  test("produces locale-standard relative times for zh-CN and en-US", () => {
    const now = 1_750_000_000_000;
    const zh = new Intl.RelativeTimeFormat("zh-CN", {
      numeric: "auto",
      style: "narrow",
    });
    const en = new Intl.RelativeTimeFormat("en-US", {
      numeric: "auto",
      style: "narrow",
    });
    expect(formatRelativeTime(0, "zh-CN", now)).toBe(zh.format(0, "second"));
    expect(formatRelativeTime(now - 45_000, "en-US", now)).toBe(
      en.format(0, "second"),
    );
    expect(formatRelativeTime(now - 12 * 60_000, "zh-CN", now)).toBe(
      zh.format(-12, "minute"),
    );
    expect(formatRelativeTime(now - 4 * 3_600_000, "en-US", now)).toBe(
      en.format(-4, "hour"),
    );
    expect(formatRelativeTime(now - 65 * 86_400_000, "en-US", now)).toBe(
      en.format(-2, "month"),
    );
  });
});

describe("createCopyFeedbackController (useCopyFeedback unmount safety)", () => {
  test("ignores post-unmount clipboard resolution and never leaves active reset timers", async () => {
    let resolveWrite!: (ok: boolean) => void;
    const copiedChanges: boolean[] = [];
    const activeTimers = new Set<number>();
    let nextTimerId = 1;

    const controller = createCopyFeedbackController({
      durationMs: 1_500,
      writeText: () =>
        new Promise<boolean>((resolve) => {
          resolveWrite = resolve;
        }),
      onCopiedChange: (copied) => copiedChanges.push(copied),
      scheduleReset: (_cb) => {
        const id = nextTimerId++;
        activeTimers.add(id);
        return () => {
          activeTimers.delete(id);
        };
      },
    });

    const pendingCopy = controller.copy("diagnostic payload");
    // Unmount before async clipboard write resolves.
    controller.dispose();
    resolveWrite(true);
    const result = await pendingCopy;

    expect(result).toBe(false);
    expect(copiedChanges).toEqual([]);
    expect(activeTimers.size).toBe(0);
  });

  test("sets copied flag, cancels superseded timers, and clears timer on unmount", async () => {
    const copiedChanges: boolean[] = [];
    const activeTimers = new Map<number, () => void>();
    let nextTimerId = 1;

    const controller = createCopyFeedbackController({
      durationMs: 1_500,
      writeText: async () => true,
      onCopiedChange: (copied) => copiedChanges.push(copied),
      scheduleReset: (cb) => {
        const id = nextTimerId++;
        activeTimers.set(id, cb);
        return () => {
          activeTimers.delete(id);
        };
      },
    });

    expect(await controller.copy("first")).toBe(true);
    expect(copiedChanges).toEqual([true]);
    expect(activeTimers.size).toBe(1);

    // Triggering a second copy replaces the previous timer.
    expect(await controller.copy("second")).toBe(true);
    expect(activeTimers.size).toBe(1);

    // Disposing clears the live timer cleanly.
    controller.dispose();
    expect(activeTimers.size).toBe(0);
  });
});

describe("fuzzyFilter (@leeoniya/ufuzzy)", () => {
  test("matches Chinese, English, subsequences, and path segments with tighter relevance ranked first", () => {
    const entries = [
      { id: "archive", text: "归档管理 archive history cleanup" },
      { id: "ws-deep", text: "src/features/workspace/workspaceUtils.ts" },
      { id: "ws-tight", text: "app/ws/utils.ts" },
      { id: "cmd", text: "Command Palette New Thread" },
      { id: "proxy", text: "常规设置 代理 proxy network" },
    ];

    expect(
      fuzzyFilter(entries, "归档", (e) => e.text).map((e) => e.id),
    ).toEqual(["archive"]);
    expect(
      fuzzyFilter(entries, "proxy 代理", (e) => e.text).map((e) => e.id),
    ).toEqual(["proxy"]);
    expect(fuzzyFilter(entries, "cmd", (e) => e.text).map((e) => e.id)).toEqual(
      ["cmd"],
    );
    // Tighter subsequence match ("app/ws/utils.ts") ranks ahead of wider match ("src/features/workspace/workspaceUtils.ts").
    expect(
      fuzzyFilter(entries, "wsutils", (e) => e.text).map((e) => e.id),
    ).toEqual(["ws-tight", "ws-deep"]);
    // Path segment matching with highlights.
    const pathMatches = fuzzyFilterWithHighlights(
      entries,
      "src/workspace/utils",
      (e) => e.text,
    );
    expect(pathMatches.map((m) => m.item.id)).toEqual(["ws-deep"]);
    expect(pathMatches[0]?.ranges?.length).toBeGreaterThan(0);
  });

  test("avoids exponential backtracking, handles leading hyphens, multiline text, and emoji safely", () => {
    const adversarialQuery = `${"a".repeat(40)}z`;
    const adversarialHaystack = [
      `${"a".repeat(80)}x`,
      `${"a".repeat(80)} z`,
      `${"a".repeat(80)}z`,
    ];
    const started = performance.now();
    const advResult = fuzzyFilter(
      adversarialHaystack,
      adversarialQuery,
      (value) => value,
    );
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(50);
    expect(advResult).toEqual([`${"a".repeat(80)}z`]);

    // Leading `-` / `--` must never trigger negation exclusion.
    expect(
      fuzzyFilter(["gpt-4o", "claude-sonnet", "gpt 4o"], "-4o", (s) => s),
    ).toEqual(["gpt-4o", "gpt 4o"]);
    expect(
      fuzzyFilter(["cli --verbose", "cli --quiet"], "--verbose", (s) => s),
    ).toEqual(["cli --verbose"]);

    // Multiline text matches across line breaks with exact highlight ranges.
    const multiline = fuzzyFilterWithHighlights(
      ["alpha\nbeta gamma", "other line"],
      "alpha beta",
      (s) => s,
    );
    expect(multiline.map((m) => m.item)).toEqual(["alpha\nbeta gamma"]);

    // Surrogate-pair emoji queries match safely without throwing.
    const emojiItems = ["🚀 deploy pipeline", "docs update"];
    expect(fuzzyFilter(emojiItems, "🚀", (s) => s)).toEqual([
      "🚀 deploy pipeline",
    ]);
    expect(fuzzyFilter(emojiItems, "🚀 deploy", (s) => s)).toEqual([
      "🚀 deploy pipeline",
    ]);
  });
});
