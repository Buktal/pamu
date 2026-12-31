/**
 * Shared human-readable byte-size, date/time, token, cost-confidence, percentage,
 * and rate-limit countdown formatting helpers for renderer UI.
 * Pure, host-independent helpers without business-feature or i18n imports.
 */
import type { CostConfidence } from "@pamu/contracts";
import { clamp } from "es-toolkit";

export type ByteUnitStandard = "iec" | "jedec";
export type ByteUnitTier = "B" | "K" | "M" | "G";

export interface FormatByteSizeOptions {
  /** Unit suffix family: `"iec"` (`B`, `KiB`, `MiB`, `GiB`) or `"jedec"` (`B`, `KB`, `MB`, `GB`). Defaults to `"iec"`. */
  standard?: ByteUnitStandard;
  /** Lowest unit tier to emit (e.g. `"K"` for download progress labels). Defaults to `"B"`. */
  minUnit?: ByteUnitTier;
  /** Highest unit tier to escalate to (e.g. `"M"` to stay in MiB/MB). Defaults to `"G"`. */
  maxUnit?: ByteUnitTier;
  /** Per-tier fractional digit overrides. Defaults to `{ B: 0, K: 1, M: 1, G: 2 }`. */
  decimals?: Partial<Record<ByteUnitTier, number>>;
  /** Clamps positive sub-unit values up to `1` in `minUnit` when `minUnit` is above `"B"` and decimals is `0`. */
  clampPositiveMinUnit?: boolean;
}

const BYTE_TIERS: readonly ByteUnitTier[] = ["B", "K", "M", "G"];
const NANODOLLARS_PER_USD = 1_000_000_000;

const TIER_DIVISORS: Readonly<Record<ByteUnitTier, number>> = {
  B: 1,
  K: 1024,
  M: 1024 * 1024,
  G: 1024 * 1024 * 1024,
};

const UNIT_LABELS: Readonly<
  Record<ByteUnitStandard, Readonly<Record<ByteUnitTier, string>>>
> = {
  iec: { B: "B", K: "KiB", M: "MiB", G: "GiB" },
  jedec: { B: "B", K: "KB", M: "MB", G: "GB" },
};

const DEFAULT_DECIMALS: Readonly<Record<ByteUnitTier, number>> = {
  B: 0,
  K: 1,
  M: 1,
  G: 2,
};

// Formats a byte count using binary powers of 1024 with configurable unit labels, bounds, and decimal precision.
export function formatByteSize(
  bytes: number,
  options?: FormatByteSizeOptions,
): string {
  const standard = options?.standard ?? "iec";
  const minIndex = Math.max(0, BYTE_TIERS.indexOf(options?.minUnit ?? "B"));
  const maxIndex = Math.max(
    minIndex,
    BYTE_TIERS.indexOf(options?.maxUnit ?? "G"),
  );
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;

  if (safe === 0) {
    const tier = BYTE_TIERS[minIndex] ?? "B";
    const places = options?.decimals?.[tier] ?? DEFAULT_DECIMALS[tier];
    return `${(0).toFixed(places)} ${UNIT_LABELS[standard][tier]}`;
  }

  let tierIndex = minIndex;
  while (tierIndex < maxIndex) {
    const nextTier = BYTE_TIERS[tierIndex + 1];
    if (!nextTier || safe < TIER_DIVISORS[nextTier]) {
      break;
    }
    tierIndex += 1;
  }

  const tier = BYTE_TIERS[tierIndex] ?? "B";
  const scaled = safe / TIER_DIVISORS[tier];
  const places = options?.decimals?.[tier] ?? DEFAULT_DECIMALS[tier];
  const label = UNIT_LABELS[standard][tier];

  if (places === 0) {
    const rounded = Math.round(scaled);
    const value =
      options?.clampPositiveMinUnit && tierIndex === minIndex && minIndex > 0
        ? Math.max(1, rounded)
        : rounded;
    return `${value} ${label}`;
  }

  return `${scaled.toFixed(places)} ${label}`;
}

/** Maximum number of entries cached in each module-level `Intl` formatter map. */
export const MAX_INTL_FORMATTER_CACHE = 32;

const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();
const compactUnitFormatters = new Map<string, Intl.NumberFormat>();

// Inserts one cache entry using bounded FIFO eviction to prevent unbounded growth.
function setBoundedCacheEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

// Returns a cached Intl.RelativeTimeFormat configured for compact auto-labeled relative timestamps.
function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  const key = locale.trim() || "en-US";
  let formatter = relativeTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(key, {
      numeric: "auto",
      style: "narrow",
    });
    setBoundedCacheEntry(
      relativeTimeFormatters,
      key,
      formatter,
      MAX_INTL_FORMATTER_CACHE,
    );
  }
  return formatter;
}

// Returns a cached Intl.NumberFormat configured for compact narrow duration units without "ago" suffixes.
function getCompactUnitFormatter(
  locale: string,
  unit: "minute" | "hour" | "day",
): Intl.NumberFormat {
  const key = `${locale.trim() || "en-US"}:${unit}`;
  let formatter = compactUnitFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale.trim() || "en-US", {
      style: "unit",
      unit,
      unitDisplay: "narrow",
    });
    setBoundedCacheEntry(
      compactUnitFormatters,
      key,
      formatter,
      MAX_INTL_FORMATTER_CACHE,
    );
  }
  return formatter;
}

// Formats a compact relative timestamp using Web Standard `Intl.RelativeTimeFormat` and `Intl.NumberFormat` units.
export function formatRelativeTime(
  timestampMs: number,
  locale: string,
  nowMs: number = Date.now(),
): string {
  const key = locale.trim() || "en-US";
  const isZh = key.toLowerCase().startsWith("zh");
  const justNow = isZh
    ? "刚刚"
    : getRelativeTimeFormatter(key).format(0, "second");
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return justNow;
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSeconds < 60) {
    return justNow;
  }
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) {
    return getCompactUnitFormatter(key, "minute").format(minutes);
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return getCompactUnitFormatter(key, "hour").format(hours);
  }
  const days = Math.floor(hours / 24);
  return getCompactUnitFormatter(key, "day").format(days);
}

/** Maximum number of distinct locale identifiers cached for turn timestamp hour-cycle lookup. */
export const MAX_TURN_TIME_LOCALE_CACHE = 32;

const turnTimeHourDigitsCache = new Map<string, "numeric" | "2-digit">();

// Resolves 12-hour vs 24-hour clock digit padding from the active locale with bounded FIFO eviction.
function resolveTurnHourDigits(locale: string): "numeric" | "2-digit" {
  const key = locale.trim() || "en-US";
  const cached = turnTimeHourDigitsCache.get(key);
  if (cached) return cached;
  const { hourCycle } = new Intl.DateTimeFormat(key, {
    hour: "numeric",
  }).resolvedOptions();
  const digits: "numeric" | "2-digit" =
    hourCycle === "h11" || hourCycle === "h12" ? "numeric" : "2-digit";
  setBoundedCacheEntry(
    turnTimeHourDigitsCache,
    key,
    digits,
    MAX_TURN_TIME_LOCALE_CACHE,
  );
  return digits;
}

// Formats a completed turn timestamp as same-day time, yesterday label, or short localized date-time.
export function formatTurnTimestampLabel(
  timestampMs: number | null | undefined,
  locale: string,
  formatYesterday: (time: string) => string,
  nowMs: number = Date.now(),
): string | null {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  if (Number.isNaN(date.getTime()) || Number.isNaN(now.getTime())) {
    return null;
  }
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

  const key = locale.trim() || "en-US";
  const hour = resolveTurnHourDigits(key);
  const timeText = new Intl.DateTimeFormat(key, {
    hour,
    minute: "2-digit",
  }).format(date);

  if (sameDay(date, now)) {
    return timeText;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) {
    return formatYesterday(timeText);
  }
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(key, {
      month: "numeric",
      day: "numeric",
      hour,
      minute: "2-digit",
    }).format(date);
  }
  return new Intl.DateTimeFormat(key, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour,
    minute: "2-digit",
  }).format(date);
}

// Formats an archive list timestamp for display using Intl.DateTimeFormat with safe fallback.
export function formatArchiveTimestamp(
  timestampMs: number,
  locale: string,
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestampMs));
}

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

/** Maximum byte size for generating inline base64 image thumbnail previews in the renderer. */
export const INLINE_IMAGE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

// Encodes raw bytes to standard base64 safely without overflowing call stacks on large buffers.
export function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

// Encodes arbitrary UTF-8 strings (including CJK and emoji) to standard base64 safely in browser and Bun runtimes.
export function encodeUtf8ToBase64(text: string): string {
  return encodeBytesToBase64(new TextEncoder().encode(text));
}

/** Upper character bound for pretty-printing raw JSON payloads on the main thread. */
const MAX_JSON_PRETTY_PRINT_CHARS = 256 * 1024;

// Formats a structured JSON string with 2-space indentation when valid and bounded, falling back to raw text.
export function formatStructuredJsonText(raw: string): string {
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
