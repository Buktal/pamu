/**
 * Behavior and privacy-boundary tests for Pamu's GitHub feedback URL builder.
 * Verifies canonical repository URLs, environment labels, allowlisted query parameters,
 * external URL validator compatibility, and strict exclusion of sensitive or free-form data.
 */
import { describe, expect, test } from "bun:test";
import {
  BUG_REPORT_AREAS,
  type BugReportArea,
  buildBugReportUrl,
  formatFeedbackEnvironment,
  PAMU_BUG_REPORT_BASE_URL,
  PAMU_DISCUSSIONS_IDEAS_URL,
  PAMU_INSTALL_GUIDE_URL,
} from "@/features/shell/diagnostics/feedbackLinks";
import { classifyExternalUrl } from "@/lib/externalUrl";

describe("canonical feedback URLs", () => {
  test("exports exact repository URLs and all pass classifyExternalUrl", () => {
    expect(PAMU_INSTALL_GUIDE_URL).toBe(
      "https://github.com/Buktal/pamu/blob/main/docs/user/install.md",
    );
    expect(PAMU_BUG_REPORT_BASE_URL).toBe(
      "https://github.com/Buktal/pamu/issues/new",
    );
    expect(PAMU_DISCUSSIONS_IDEAS_URL).toBe(
      "https://github.com/Buktal/pamu/discussions/categories/ideas",
    );

    for (const url of [
      PAMU_INSTALL_GUIDE_URL,
      PAMU_BUG_REPORT_BASE_URL,
      PAMU_DISCUSSIONS_IDEAS_URL,
    ]) {
      expect(classifyExternalUrl(url).kind).toBe("allowed");
    }
  });

  test("exports canonical bug_report.yml area options verbatim", () => {
    const expectedAreas: readonly BugReportArea[] = [
      "Desktop UI & Shell",
      "Thread & Turn Execution",
      "Providers & CLI Discovery",
      "Workspace Files, Git & Terminal",
      "Auto-Updater & Diagnostics",
      "Packaging, Install & CI",
      "Docs",
      "Not sure",
    ];
    expect<readonly BugReportArea[]>(BUG_REPORT_AREAS).toEqual(expectedAreas);
  });
});

describe("formatFeedbackEnvironment", () => {
  test("formats platform and known packaging kind without exposing host details", () => {
    expect(formatFeedbackEnvironment("windows", "nsis")).toBe("Windows (NSIS)");
    expect(formatFeedbackEnvironment("macos", "dmg")).toBe("macOS (DMG)");
    expect(formatFeedbackEnvironment("linux", "deb")).toBe("Linux (DEB)");
    expect(formatFeedbackEnvironment("linux", "appimage")).toBe(
      "Linux (AppImage)",
    );
    expect(formatFeedbackEnvironment("windows", "dev")).toBe("Windows (Dev)");
    expect(formatFeedbackEnvironment("windows", "unknown")).toBe("Windows");
    expect(formatFeedbackEnvironment("macos", null)).toBe("macOS");
    expect(formatFeedbackEnvironment("linux")).toBe("Linux");
  });
});

describe("buildBugReportUrl", () => {
  test("sets template=bug_report.yml and pre-fills allowlisted non-sensitive metadata", () => {
    const href = buildBugReportUrl({
      version: "v0.1.0",
      platform: "windows",
      packagingKind: "nsis",
      area: "Thread & Turn Execution",
      errorId: "PAMU-TURN-1234",
      title: "Turn failed during streaming",
    });

    expect(classifyExternalUrl(href).kind).toBe("allowed");
    const parsed = new URL(href);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(PAMU_BUG_REPORT_BASE_URL);
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get("version")).toBe("0.1.0");
    expect(parsed.searchParams.get("environment")).toBe("Windows (NSIS)");
    expect(parsed.searchParams.get("area")).toBe("Thread & Turn Execution");
    expect(parsed.searchParams.get("error_id")).toBe("PAMU-TURN-1234");
    expect(parsed.searchParams.get("title")).toBe(
      "Turn failed during streaming",
    );
  });

  test("omits blank optional parameters and normalizes version and error_id tokens", () => {
    const minimalHref = buildBugReportUrl({});
    const minimal = new URL(minimalHref);
    expect([...minimal.searchParams.keys()]).toEqual(["template"]);
    expect(minimal.searchParams.get("template")).toBe("bug_report.yml");

    const sanitizedHref = buildBugReportUrl({
      version: "  V0.1.1-beta.1\r\n",
      platform: "macos",
      packagingKind: "dmg",
      errorId: "  err-abc\t\n123  ",
      title: "  Short\n\ttitle  ",
    });
    expect(classifyExternalUrl(sanitizedHref).kind).toBe("allowed");
    const sanitized = new URL(sanitizedHref);
    expect(sanitized.searchParams.get("version")).toBe("0.1.1-beta.1");
    expect(sanitized.searchParams.get("environment")).toBe("macOS (DMG)");
    expect(sanitized.searchParams.get("error_id")).toBe("err-abc123");
    expect(sanitized.searchParams.get("title")).toBe("Short title");
  });

  test("enforces length bounds and never serializes unexpected sensitive fields", () => {
    const longErrorId = `ERR-${"A".repeat(200)}`;
    const longVersion = `v${"1".repeat(80)}`;
    const longTitle = `Bug ${"x".repeat(300)}`;
    const leakedExtras = {
      version: longVersion,
      platform: "linux" as const,
      packagingKind: "deb" as const,
      area: "Auto-Updater & Diagnostics" as const,
      errorId: longErrorId,
      title: longTitle,
      // Attempted sensitive fields that must never be read or serialized.
      body: "C:\\Users\\secret\\project\\src\\main.rs",
      logs: "Authorization: Bearer sk-secret-token",
      stack: "Error: boom at /home/alice/repo/index.ts:42",
      workspacePath: "/Users/alice/private-repo",
      username: "alice",
    };

    const href = buildBugReportUrl(leakedExtras);
    expect(classifyExternalUrl(href).kind).toBe("allowed");
    const parsed = new URL(href);
    const paramKeys = [...parsed.searchParams.keys()].sort();
    expect(paramKeys).toEqual([
      "area",
      "environment",
      "error_id",
      "template",
      "title",
      "version",
    ]);
    expect(
      (parsed.searchParams.get("error_id") ?? "").length,
    ).toBeLessThanOrEqual(64);
    expect(
      (parsed.searchParams.get("version") ?? "").length,
    ).toBeLessThanOrEqual(32);
    expect((parsed.searchParams.get("title") ?? "").length).toBeLessThanOrEqual(
      120,
    );
    expect(href).not.toContain("secret");
    expect(href).not.toContain("alice");
    expect(href).not.toContain("private-repo");
    expect(href).not.toContain("Bearer");
  });
});
