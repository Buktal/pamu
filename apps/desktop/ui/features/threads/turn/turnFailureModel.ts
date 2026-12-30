/**
 * Pure models for turn-level failure normalization, latest-failed-turn retry eligibility,
 * and structured clipboard diagnostics formatting.
 */
import type { FailureDetail, Turn } from "@pamu/contracts";

export interface FailureDiagnosticsLabels {
  heading: string;
  categoryLabel: string;
  categoryName: string;
  codeLabel: string;
  errorIdLabel: string;
  summaryLabel: string;
  detailLabel: string;
  truncatedNotice: string;
}

// Resolves a Turn's structured FailureDetail, synthesizing a safe fallback should a failed turn reach the UI without one.
export function resolveTurnFailure(turn: Turn): FailureDetail | null {
  if (turn.status !== "failed") return null;
  if (turn.failure) return turn.failure;

  // The runtime attaches `failure` to every failed turn it exposes; persisted rows lacking
  // `failure_json` are synthesized in Rust by `hydrate_turn_items`, the single parser of that text.
  // Persisted error text is therefore kept only as raw detail here and never re-parsed.
  const rawError = turn.error?.trim() ?? "";
  return {
    category: "unknown",
    code: null,
    summary: "",
    errorId: turn.id,
    retryable: true,
    rawDetail: rawError.length > 0 ? rawError : null,
    rawDetailTruncated: false,
    resetAtMs: null,
    retryAfterMs: null,
  };
}

// Returns true strictly when turnId is the final turn of the thread and ended in the failed state.
export function isLatestFailedTurn(
  turns: readonly Turn[],
  turnId: string,
): boolean {
  const lastTurn = turns[turns.length - 1];
  return (
    lastTurn !== undefined &&
    lastTurn.id === turnId &&
    lastTurn.status === "failed"
  );
}

/** Upper character bound for pretty-printing raw JSON payloads in the failure detail modal. */
const MAX_JSON_PRETTY_PRINT_CHARS = 256 * 1024;

// Formats raw failure output for scannable display, pretty-printing pure JSON payloads without mutating plain logs.
export function formatFailureRawDetail(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_JSON_PRETTY_PRINT_CHARS ||
    (!trimmed.startsWith("{") && !trimmed.startsWith("["))
  ) {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Non-JSON payloads stay untouched so stack traces and log lines preserve exact formatting.
  }
  return raw;
}

// Returns true when rawDetail carries content distinct from summary so the detail modal avoids duplicate copy.
export function hasDistinctRawDetail(
  summary: string,
  rawDetail: string | null,
): boolean {
  const trimmedRaw = rawDetail?.trim() ?? "";
  if (trimmedRaw.length === 0) return false;
  return trimmedRaw !== summary.trim();
}

// Formats a complete structured diagnostic text block suitable for copying to the clipboard.
export function formatFailureDiagnosticsText(
  detail: FailureDetail,
  labels: FailureDiagnosticsLabels,
): string {
  const lines: string[] = [
    labels.heading,
    `${labels.categoryLabel}: ${labels.categoryName}`,
  ];
  if (detail.code) {
    lines.push(`${labels.codeLabel}: ${detail.code}`);
  }
  lines.push(`${labels.errorIdLabel}: ${detail.errorId}`);
  lines.push(`${labels.summaryLabel}: ${detail.summary}`);
  if (detail.rawDetail) {
    lines.push("");
    lines.push(`${labels.detailLabel}:`);
    lines.push(detail.rawDetail);
    if (detail.rawDetailTruncated) {
      lines.push(labels.truncatedNotice);
    }
  }
  return lines.join("\n");
}
