/**
 * Shared human-readable byte-size and date/time formatting helpers for renderer UI.
 * Pure, host-independent helpers without business-feature or i18n imports.
 */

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

const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

// Returns a cached Intl.RelativeTimeFormat configured for compact auto-labeled relative timestamps.
function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  const key = locale.trim() || "en-US";
  let formatter = relativeTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(key, {
      numeric: "auto",
      style: "narrow",
    });
    relativeTimeFormatters.set(key, formatter);
  }
  return formatter;
}

// Formats a compact relative timestamp using Web Standard `Intl.RelativeTimeFormat`.
export function formatRelativeTime(
  timestampMs: number,
  locale: string,
  nowMs: number = Date.now(),
): string {
  const formatter = getRelativeTimeFormatter(locale);
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return formatter.format(0, "second");
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSeconds < 60) {
    return formatter.format(0, "second");
  }
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) {
    return formatter.format(-minutes, "minute");
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return formatter.format(-hours, "hour");
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return formatter.format(-days, "day");
  }
  const months = Math.floor(days / 30);
  return formatter.format(-months, "month");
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
