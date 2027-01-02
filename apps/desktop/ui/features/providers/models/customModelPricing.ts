/**
 * Exact fixed-point decimal conversion and validation helpers for per-model orthogonal
 * 3-state pricing (`catalog` / `free` / `custom`) stored in integer nanodollars per 1M tokens.
 */

import {
  type CustomModelPricing,
  MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION,
} from "@pamu/contracts";

const NANODOLLARS_PER_USD_BIGINT = 1_000_000_000n;
const MAX_RATE_BIGINT = BigInt(MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION);
const DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

export type CustomModelPricingMode = CustomModelPricing["mode"];

export interface CustomModelPricingDraft {
  mode: CustomModelPricingMode;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  cacheReadUsdPerMillion: string;
  cacheWriteUsdPerMillion: string;
}

// Formats an integer nanodollars-per-1M-tokens rate into a clean decimal USD string without float drift.
export function formatNanodollarsToUsdPerMillion(
  nanodollars: number | null | undefined,
): string {
  if (
    typeof nanodollars !== "number" ||
    !Number.isInteger(nanodollars) ||
    nanodollars < 0
  ) {
    return "";
  }
  const value = BigInt(nanodollars);
  const whole = value / NANODOLLARS_PER_USD_BIGINT;
  const rem = value % NANODOLLARS_PER_USD_BIGINT;
  if (rem === 0n) {
    return whole.toString();
  }
  const frac = rem.toString().padStart(9, "0").replace(/0+$/, "");
  return `${whole.toString()}.${frac}`;
}

// Parses a non-negative decimal USD-per-1M-tokens string into exact integer nanodollars (`0..=10^15`).
export function parseUsdPerMillionToNanodollars(
  raw: string,
  options: { required: boolean },
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return options.required ? { ok: false } : { ok: true, value: null };
  }
  if (!DECIMAL_PATTERN.test(trimmed)) {
    return { ok: false };
  }
  const [intPart = "0", fracPart = ""] = trimmed.split(".");
  const normalizedInt = intPart.replace(/^0+(?=\d)/, "");
  // Guard against absurdly long integer strings before BigInt scaling.
  if (normalizedInt.length > 10) {
    return { ok: false };
  }
  const paddedFrac = fracPart.slice(0, 9).padEnd(9, "0");
  let scaled =
    BigInt(normalizedInt) * NANODOLLARS_PER_USD_BIGINT + BigInt(paddedFrac);
  const roundDigit = fracPart.charCodeAt(9);
  if (!Number.isNaN(roundDigit) && roundDigit >= 53) {
    scaled += 1n;
  }
  if (scaled < 0n || scaled > MAX_RATE_BIGINT) {
    return { ok: false };
  }
  return { ok: true, value: Number(scaled) };
}

// Creates an editable string-backed pricing draft from a persisted `CustomModelPricing` contract.
export function createCustomModelPricingDraft(
  pricing: CustomModelPricing | undefined,
): CustomModelPricingDraft {
  if (!pricing || pricing.mode === "catalog") {
    return {
      mode: "catalog",
      inputUsdPerMillion: "",
      outputUsdPerMillion: "",
      cacheReadUsdPerMillion: "",
      cacheWriteUsdPerMillion: "",
    };
  }
  if (pricing.mode === "free") {
    return {
      mode: "free",
      inputUsdPerMillion: "",
      outputUsdPerMillion: "",
      cacheReadUsdPerMillion: "",
      cacheWriteUsdPerMillion: "",
    };
  }
  return {
    mode: "custom",
    inputUsdPerMillion: formatNanodollarsToUsdPerMillion(
      pricing.inputNanodollarsPerMillion,
    ),
    outputUsdPerMillion: formatNanodollarsToUsdPerMillion(
      pricing.outputNanodollarsPerMillion,
    ),
    cacheReadUsdPerMillion: formatNanodollarsToUsdPerMillion(
      pricing.cacheReadNanodollarsPerMillion,
    ),
    cacheWriteUsdPerMillion: formatNanodollarsToUsdPerMillion(
      pricing.cacheWriteNanodollarsPerMillion,
    ),
  };
}

// Validates and compiles a `CustomModelPricingDraft` into a persisted `CustomModelPricing` value.
export function compileCustomModelPricingDraft(
  draft: CustomModelPricingDraft,
): { ok: true; value: CustomModelPricing } | { ok: false } {
  if (draft.mode === "catalog") {
    return { ok: true, value: { mode: "catalog" } };
  }
  if (draft.mode === "free") {
    return { ok: true, value: { mode: "free" } };
  }
  const input = parseUsdPerMillionToNanodollars(draft.inputUsdPerMillion, {
    required: true,
  });
  const output = parseUsdPerMillionToNanodollars(draft.outputUsdPerMillion, {
    required: true,
  });
  const cacheRead = parseUsdPerMillionToNanodollars(
    draft.cacheReadUsdPerMillion,
    { required: false },
  );
  const cacheWrite = parseUsdPerMillionToNanodollars(
    draft.cacheWriteUsdPerMillion,
    { required: false },
  );
  if (
    !input.ok ||
    input.value === null ||
    !output.ok ||
    output.value === null ||
    !cacheRead.ok ||
    !cacheWrite.ok
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      mode: "custom",
      inputNanodollarsPerMillion: input.value,
      outputNanodollarsPerMillion: output.value,
      cacheReadNanodollarsPerMillion: cacheRead.value,
      cacheWriteNanodollarsPerMillion: cacheWrite.value,
    },
  };
}
