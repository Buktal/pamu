/**
 * Unit tests covering shared renderer foundation helpers:
 * `formatByteSize`, `utf8ByteLength`, `extractPathBasename`, and `isModKeyPressed`.
 */
import { describe, expect, test } from "bun:test";
import { extractPathBasename } from "@/features/workspaces/workspacePath";
import { formatByteSize } from "@/lib/format";
import { isModKeyPressed } from "@/lib/shortcuts";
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
