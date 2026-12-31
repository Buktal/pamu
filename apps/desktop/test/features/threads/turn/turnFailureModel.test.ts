/**
 * Behavior tests for turn-level failure resolution, latest-failed-turn retry eligibility,
 * and structured diagnostic clipboard payload formatting.
 */
import { describe, expect, test } from "bun:test";
import type { FailureDetail, Turn } from "@pamu/contracts";
import {
  formatFailureDiagnosticsText,
  hasDistinctRawDetail,
  isLatestFailedTurn,
  resolveTurnFailure,
} from "@/features/threads/failure";
import { formatStructuredJsonText } from "@/lib/format";

// Builds a Turn fixture with optional status and structured failure detail.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt: "Run tests",
    response: "",
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    error: null,
    items: [],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: 2000,
    skills: [],
    ...overrides,
  };
}

describe("turnFailureModel", () => {
  test("resolves structured failure details and synthesizes a safe fallback for failed turns without one", () => {
    const detail: FailureDetail = {
      category: "rate_limit",
      code: "429",
      summary: "Rate limit exceeded",
      errorId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      retryable: true,
      rawDetail: "HTTP 429 Too Many Requests",
      rawDetailTruncated: false,
      resetAtMs: null,
      retryAfterMs: null,
    };

    expect(
      resolveTurnFailure(makeTurn({ status: "failed", failure: detail })),
    ).toEqual(detail);

    // Persisted error text is parsed only in Rust; the frontend keeps it as raw detail under the turn id.
    const fallback = resolveTurnFailure(
      makeTurn({
        id: "legacy-1",
        status: "failed",
        error:
          "Provider exited unexpectedly\n错误编号：12345678-1234-1234-1234-1234567890ab",
        failure: null,
      }),
    );
    expect(fallback).toEqual({
      category: "unknown",
      code: null,
      summary: "",
      errorId: "legacy-1",
      retryable: true,
      rawDetail:
        "Provider exited unexpectedly\n错误编号：12345678-1234-1234-1234-1234567890ab",
      rawDetailTruncated: false,
      resetAtMs: null,
      retryAfterMs: null,
    });

    expect(
      resolveTurnFailure(makeTurn({ id: "silent-1", status: "failed" })),
    ).toMatchObject({ summary: "", rawDetail: null, errorId: "silent-1" });

    expect(resolveTurnFailure(makeTurn({ status: "completed" }))).toBeNull();
  });

  test("grants retry eligibility strictly to the latest turn when that turn failed", () => {
    const t1 = makeTurn({ id: "t-1", status: "failed" });
    const t2 = makeTurn({ id: "t-2", status: "failed" });
    expect(isLatestFailedTurn([t1, t2], "t-1")).toBe(false);
    expect(isLatestFailedTurn([t1, t2], "t-2")).toBe(true);

    // Once a retry turn is appended and running/completed, the earlier failed turn is no longer retryable.
    const t3 = makeTurn({ id: "t-3", status: "running", completedAt: null });
    expect(isLatestFailedTurn([t1, t2, t3], "t-2")).toBe(false);
    expect(isLatestFailedTurn([t1, t2, t3], "t-3")).toBe(false);
  });

  test("formats complete structured diagnostic text including error ID, category, summary, and raw detail", () => {
    const formatted = formatFailureDiagnosticsText(
      {
        category: "auth",
        code: "401",
        summary: "Authentication failed",
        errorId: "12345678-1234-1234-1234-1234567890ab",
        retryable: false,
        rawDetail: "Authorization: Bearer [REDACTED]",
        rawDetailTruncated: true,
        resetAtMs: null,
        retryAfterMs: null,
      },
      {
        heading: "Pamu Turn Failure Diagnostics",
        categoryLabel: "Category",
        categoryName: "Authentication",
        codeLabel: "Code",
        errorIdLabel: "Pamu Error ID",
        summaryLabel: "Summary",
        detailLabel: "Raw Details",
        truncatedNotice: "(truncated to 32 KiB)",
      },
    );

    expect(formatted).toContain("Pamu Turn Failure Diagnostics");
    expect(formatted).toContain("Category: Authentication");
    expect(formatted).toContain("Code: 401");
    expect(formatted).toContain(
      "Pamu Error ID: 12345678-1234-1234-1234-1234567890ab",
    );
    expect(formatted).toContain("Summary: Authentication failed");
    expect(formatted).toContain("Authorization: Bearer [REDACTED]");
    expect(formatted).toContain("(truncated to 32 KiB)");

    const omittedErrorId = formatFailureDiagnosticsText(
      {
        category: "unknown",
        code: null,
        summary: "Fallback error",
        errorId: "turn-synthetic-1",
        retryable: true,
        rawDetail: null,
        rawDetailTruncated: false,
        resetAtMs: null,
        retryAfterMs: null,
      },
      {
        heading: "Pamu Turn Failure Diagnostics",
        categoryLabel: "Category",
        categoryName: "Unknown",
        codeLabel: "Code",
        errorIdLabel: "Pamu Error ID",
        summaryLabel: "Summary",
        detailLabel: "Raw Details",
        truncatedNotice: "(truncated to 32 KiB)",
      },
      null,
    );
    expect(omittedErrorId).not.toContain("Pamu Error ID:");
    expect(omittedErrorId).not.toContain("turn-synthetic-1");
  });

  test("pretty-prints valid JSON raw details while leaving plain text and stack traces untouched", () => {
    const compactJson = '{"error":{"code":"rate_limit","message":"Slow down"}}';
    expect(formatStructuredJsonText(compactJson)).toBe(
      '{\n  "error": {\n    "code": "rate_limit",\n    "message": "Slow down"\n  }\n}',
    );

    const stackTrace = "Error: ECONNRESET\n    at Socket.onError (net.js:12:4)";
    expect(formatStructuredJsonText(stackTrace)).toBe(stackTrace);

    const brokenJson = '{"error": "unterminated';
    expect(formatStructuredJsonText(brokenJson)).toBe(brokenJson);
  });

  test("detects whether rawDetail carries content distinct from summary", () => {
    expect(hasDistinctRawDetail("Rate limit exceeded", null)).toBe(false);
    expect(hasDistinctRawDetail("Rate limit exceeded", "   ")).toBe(false);
    expect(
      hasDistinctRawDetail("Rate limit exceeded", "  Rate limit exceeded\n"),
    ).toBe(false);
    expect(
      hasDistinctRawDetail("Rate limit exceeded", "HTTP 429 retry-after: 30"),
    ).toBe(true);
  });
});
