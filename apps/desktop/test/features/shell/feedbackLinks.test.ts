/**
 * Behavior and privacy-boundary tests for Pamu's GitHub feedback URL builder.
 * Verifies canonical repository URLs, environment labels, allowlisted query parameters,
 * external URL validator compatibility, and strict exclusion of sensitive or free-form data.
 */
import { describe, expect, test } from "bun:test";
import { classifyExternalUrl } from "@/lib/externalUrl";
import {
  BUG_REPORT_DIAGNOSTICS_FIELD_ID,
  BUG_REPORT_ENVIRONMENT_FIELD_ID,
  buildBugReportUrl,
  formatFeedbackEnvironment,
  formatThreadBugReportDiagnostics,
  MAX_BUG_REPORT_DIAGNOSTICS_CHARS,
  PAMU_BUG_REPORT_BASE_URL,
  PAMU_DISCUSSIONS_IDEAS_URL,
  PAMU_INSTALL_GUIDE_URL,
} from "@/lib/feedbackLinks";

describe("canonical feedback URLs", () => {
  test("exports exact repository URLs and all pass classifyExternalUrl", () => {
    expect(PAMU_INSTALL_GUIDE_URL).toBe(
      "https://github.com/Buktal/pamu/blob/main/docs/user/guide.md",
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

  test("exports canonical field IDs matching bug_report.yml", () => {
    expect(BUG_REPORT_ENVIRONMENT_FIELD_ID).toBe("environment");
    expect(BUG_REPORT_DIAGNOSTICS_FIELD_ID).toBe("diagnostics");
  });
});

describe("formatFeedbackEnvironment", () => {
  test("formats combined version, platform, packaging kind, and error ID without exposing host details", () => {
    expect(
      formatFeedbackEnvironment({
        version: "v0.1.0",
        platform: "windows",
        packagingKind: "nsis",
        errorId: "PAMU-TURN-1234",
      }),
    ).toBe("Pamu 0.1.0, Windows (NSIS), Error ID: PAMU-TURN-1234");
    expect(
      formatFeedbackEnvironment({
        platform: "macos",
        packagingKind: "dmg",
      }),
    ).toBe("macOS (DMG)");
    expect(
      formatFeedbackEnvironment({
        platform: "linux",
        packagingKind: "deb",
      }),
    ).toBe("Linux (DEB)");
    expect(
      formatFeedbackEnvironment({
        platform: "linux",
        packagingKind: "appimage",
      }),
    ).toBe("Linux (AppImage)");
    expect(
      formatFeedbackEnvironment({
        platform: "windows",
        packagingKind: "dev",
      }),
    ).toBe("Windows (Dev)");
    expect(
      formatFeedbackEnvironment({
        platform: "windows",
        packagingKind: "unknown",
      }),
    ).toBe("Windows");
    expect(
      formatFeedbackEnvironment({
        platform: "macos",
        packagingKind: null,
      }),
    ).toBe("macOS");
    expect(formatFeedbackEnvironment({ platform: "linux" })).toBe("Linux");
    expect(formatFeedbackEnvironment({ version: "0.2.0" })).toBe("Pamu 0.2.0");
    expect(formatFeedbackEnvironment({ errorId: "ERR-42" })).toBe(
      "Error ID: ERR-42",
    );
    expect(formatFeedbackEnvironment({})).toBeNull();
  });
});

describe("buildBugReportUrl", () => {
  test("sets template=bug_report.yml and pre-fills combined environment and title only", () => {
    const href = buildBugReportUrl({
      version: "v0.1.0",
      platform: "windows",
      packagingKind: "nsis",
      errorId: "PAMU-TURN-1234",
      title: "Turn failed during streaming",
    });

    expect(classifyExternalUrl(href).kind).toBe("allowed");
    const parsed = new URL(href);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(PAMU_BUG_REPORT_BASE_URL);
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get(BUG_REPORT_ENVIRONMENT_FIELD_ID)).toBe(
      "Pamu 0.1.0, Windows (NSIS), Error ID: PAMU-TURN-1234",
    );
    expect(parsed.searchParams.get("title")).toBe(
      "Turn failed during streaming",
    );
    expect(parsed.searchParams.has("version")).toBe(false);
    expect(parsed.searchParams.has("area")).toBe(false);
    expect(parsed.searchParams.has("error_id")).toBe(false);
  });

  test("omits blank optional parameters and normalizes version and errorId inside environment", () => {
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
    expect(sanitized.searchParams.get(BUG_REPORT_ENVIRONMENT_FIELD_ID)).toBe(
      "Pamu 0.1.1-beta.1, macOS (DMG), Error ID: err-abc123",
    );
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
      errorId: longErrorId,
      title: longTitle,
      // Unallowlisted or sensitive fields that must never be read or serialized.
      area: "Auto-Updater & Diagnostics",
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
    expect(paramKeys).toEqual(["environment", "template", "title"]);
    const env = parsed.searchParams.get("environment") ?? "";
    expect(env).toBe(
      `Pamu ${"1".repeat(32)}, Linux (DEB), Error ID: ${longErrorId.slice(0, 64)}`,
    );
    expect((parsed.searchParams.get("title") ?? "").length).toBeLessThanOrEqual(
      120,
    );
    expect(href).not.toContain("secret");
    expect(href).not.toContain("alice");
    expect(href).not.toContain("private-repo");
    expect(href).not.toContain("Bearer");
  });

  test("pre-fills bounded non-sensitive thread diagnostics into diagnostics without touching description", () => {
    expect(BUG_REPORT_DIAGNOSTICS_FIELD_ID).toBe("diagnostics");
    const diagnostics = formatThreadBugReportDiagnostics({
      providerKind: "claude",
      modelId: "claude-sonnet-4-6",
      reasoningEffort: "high",
      permissionMode: "auto_edit",
      turnCount: 4,
      latestTurnStatus: "failed",
      failureCategory: "provider",
      errorId: "ERR-TRACE-99",
    });
    expect(diagnostics).not.toBeNull();
    expect(diagnostics).toContain("- Agent: claude");
    expect(diagnostics).toContain("- Model: claude-sonnet-4-6 (effort: high)");
    expect(diagnostics).toContain("- Permission mode: auto_edit");
    expect(diagnostics).toContain(
      "- Turns: 4 (latest: failed, category: provider)",
    );
    expect(diagnostics).toContain("- Error ID: ERR-TRACE-99");
    expect(diagnostics).not.toContain("<!--");

    const href = buildBugReportUrl({
      version: "0.3.0",
      platform: "windows",
      packagingKind: "nsis",
      threadContext: {
        providerKind: "claude",
        modelId: "claude-sonnet-4-6",
        permissionMode: "read_only",
        turnCount: 2,
        latestTurnStatus: "failed",
        failureCategory: "network",
        errorId: "ERR-NET-7",
      },
    });
    expect(classifyExternalUrl(href).kind).toBe("allowed");
    const parsed = new URL(href);
    expect(parsed.searchParams.get(BUG_REPORT_ENVIRONMENT_FIELD_ID)).toBe(
      "Pamu 0.3.0, Windows (NSIS), Error ID: ERR-NET-7",
    );
    expect(parsed.searchParams.get(BUG_REPORT_DIAGNOSTICS_FIELD_ID)).toContain(
      "ERR-NET-7",
    );
    expect(
      parsed.searchParams.get(BUG_REPORT_DIAGNOSTICS_FIELD_ID),
    ).not.toContain("<!--");
    expect(parsed.searchParams.has("description")).toBe(false);

    const leakedFieldsHref = buildBugReportUrl({
      description: "C:\\Users\\alice\\private\\prompt.txt",
      diagnostics: "C:\\Users\\alice\\private\\trace.log",
    } as Parameters<typeof buildBugReportUrl>[0]);
    const leakedParsed = new URL(leakedFieldsHref);
    expect(leakedParsed.searchParams.has("description")).toBe(false);
    expect(leakedParsed.searchParams.has(BUG_REPORT_DIAGNOSTICS_FIELD_ID)).toBe(
      false,
    );

    const boundedDiagnostics = formatThreadBugReportDiagnostics({
      providerKind: "p".repeat(100),
      modelId: "m".repeat(300),
      reasoningEffort: "e".repeat(100),
      errorId: "E".repeat(200),
    });
    expect(boundedDiagnostics).not.toBeNull();
    expect((boundedDiagnostics ?? "").length).toBeLessThanOrEqual(
      MAX_BUG_REPORT_DIAGNOSTICS_CHARS,
    );

    expect(formatThreadBugReportDiagnostics({})).toBeNull();
  });
});
