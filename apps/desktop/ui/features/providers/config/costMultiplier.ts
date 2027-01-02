/**
 * Exact fixed-point decimal conversion and validation helpers for per-instance billing multipliers
 * persisted as basis-point integers (`100..=1_000_000` bps representing `0.01..=100.0`).
 */

import {
  DEFAULT_COST_MULTIPLIER_BPS,
  MAX_COST_MULTIPLIER_BPS,
  MIN_COST_MULTIPLIER_BPS,
} from "@pamu/contracts";

const DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

// Formats a persisted basis-point billing multiplier (`100..=1_000_000`) into a clean decimal input string.
export function formatCostMultiplierBpsInput(
  bps: number | null | undefined,
): string {
  if (typeof bps !== "number" || !Number.isInteger(bps) || bps <= 0) {
    return "";
  }
  const whole = Math.floor(bps / DEFAULT_COST_MULTIPLIER_BPS);
  const rem = bps % DEFAULT_COST_MULTIPLIER_BPS;
  if (rem === 0) {
    return String(whole);
  }
  const frac = String(rem).padStart(4, "0").replace(/0+$/, "");
  return `${whole}.${frac}`;
}

// Parses an optional user multiplier string (`0.01..=100.0`, blank -> `null`) into integer basis points.
// Validates exact range BEFORE rounding so `0.00999` or `100.00001` are strictly rejected.
export function parseCostMultiplierInput(
  raw: string,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!DECIMAL_PATTERN.test(trimmed)) {
    return { ok: false };
  }
  const [intPart = "0", fracPart = ""] = trimmed.split(".");
  const normalizedInt = intPart.replace(/^0+(?=\d)/, "");
  if (normalizedInt.length > 4) {
    return { ok: false };
  }
  const scaleLen = Math.max(4, fracPart.length);
  const scaleFactor = 10n ** BigInt(scaleLen);
  const exactScaled =
    BigInt(normalizedInt) * scaleFactor +
    BigInt(fracPart.padEnd(scaleLen, "0"));
  const minExact =
    (BigInt(MIN_COST_MULTIPLIER_BPS) * scaleFactor) /
    BigInt(DEFAULT_COST_MULTIPLIER_BPS);
  const maxExact =
    (BigInt(MAX_COST_MULTIPLIER_BPS) * scaleFactor) /
    BigInt(DEFAULT_COST_MULTIPLIER_BPS);
  if (exactScaled < minExact || exactScaled > maxExact) {
    return { ok: false };
  }

  const paddedFrac = fracPart.slice(0, 4).padEnd(4, "0");
  let bps =
    Number(normalizedInt) * DEFAULT_COST_MULTIPLIER_BPS + Number(paddedFrac);
  const roundDigit = fracPart.charCodeAt(4);
  if (!Number.isNaN(roundDigit) && roundDigit >= 53) {
    bps += 1;
  }
  if (bps < MIN_COST_MULTIPLIER_BPS || bps > MAX_COST_MULTIPLIER_BPS) {
    return { ok: false };
  }
  return { ok: true, value: bps };
}
