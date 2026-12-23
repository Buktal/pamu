/**
 * Shared token, cost confidence, percentage, and rate-limit countdown formatters.
 * Lives in `ui/lib/` so both `features/threads` and `features/usage` consume one pure source without cross-feature imports.
 */
import type { CostConfidence } from "@pamu/contracts";
import { clamp } from "es-toolkit";

const NANODOLLARS_PER_USD = 1_000_000_000;

// Formats a token integer into compact human-readable form (e.g. 1.24M, 48.5K, 920).
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.trunc(tokens).toLocaleString();
}

// Formats integer nanodollars strictly respecting three-state cost confidence (never faking $0 for unknown).
export function formatUsageUsd(
  nanodollars: number | null | undefined,
  confidence: CostConfidence,
  unknownLabel: string,
): string {
  if (
    confidence === "unknown" ||
    nanodollars === null ||
    nanodollars === undefined
  ) {
    return unknownLabel;
  }
  if (!Number.isFinite(nanodollars) || nanodollars < 0) return unknownLabel;
  if (nanodollars === 0) return "$0.00";
  const amount = nanodollars / NANODOLLARS_PER_USD;
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

// Formats a positive nanodollar cache-savings amount as USD.
export function formatSavingsUsd(nanodollars: number): string {
  if (!Number.isFinite(nanodollars) || nanodollars <= 0) return "$0.00";
  const amount = nanodollars / NANODOLLARS_PER_USD;
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

// Formats an optional [0..1] ratio into a whole-percentage string.
export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) {
    return "—";
  }
  return `${Math.round(clamp(ratio, 0, 1) * 100)}%`;
}

// Formats a remaining countdown duration in milliseconds into a compact string (e.g. "2m 15s", "1h 10m").
export function formatCountdownMs(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0s";
  const totalSecs = Math.ceil(remainingMs / 1_000);
  const hours = Math.floor(totalSecs / 3_600);
  const minutes = Math.floor((totalSecs % 3_600) / 60);
  const seconds = totalSecs % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0)
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

// Computes remaining milliseconds until `resetAtMs`, falling back to `anchorAtMs + retryAfterMs` when unset.
export function resolveRemainingRateLimitMs(
  resetAtMs: number | null | undefined,
  retryAfterMs: number | null | undefined,
  nowMs: number,
  anchorAtMs?: number | null,
): number | null {
  if (typeof resetAtMs === "number" && Number.isFinite(resetAtMs)) {
    return Math.max(0, resetAtMs - nowMs);
  }
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    if (typeof anchorAtMs === "number" && Number.isFinite(anchorAtMs)) {
      return Math.max(0, anchorAtMs + retryAfterMs - nowMs);
    }
    return retryAfterMs;
  }
  return null;
}

// Returns DESIGN.md semantic badge classes for each three-state CostConfidence level.
export function confidenceBadgeClass(confidence: CostConfidence): string {
  switch (confidence) {
    case "known":
      return "bg-success-surface text-success-surface-foreground";
    case "estimated":
      return "bg-info-surface text-info-surface-foreground";
    case "unknown":
      return "bg-warning-surface text-warning-surface-foreground";
  }
}
