/**
 * Pure presentation helpers for compact cached quota visibility and >= 90% high-usage
 * switching hints inside the Home and Thread Provider Instance switchers.
 */

import type { QuotaWindowSlot } from "@pamu/contracts";
import { clamp } from "es-toolkit";

/** Fixed usage percentage threshold triggering a restrained non-blocking switch hint. */
export const QUOTA_HIGH_USAGE_THRESHOLD_PERCENT = 90;

/** Maximum compact quota rows shown per instance option inside the switcher popover. */
const MAX_SWITCHER_QUOTA_SLOTS = 2;

const PRIMARY_QUOTA_WINDOW_IDS = new Set([
  "primary",
  "secondary",
  "five_hour",
  "seven_day",
]);

export interface HighQuotaUsageMatch {
  window: QuotaWindowSlot;
  usedPercent: number;
  remainingPercent: number;
}

// Returns whether a quota slot carries a usable label and at least one numeric reading.
function isDisplayableQuotaSlot(slot: QuotaWindowSlot): boolean {
  if (!slot.label.trim()) return false;
  const hasPercent =
    typeof slot.usedPercent === "number" && Number.isFinite(slot.usedPercent);
  const hasReset =
    typeof slot.resetAtMs === "number" && Number.isFinite(slot.resetAtMs);
  return hasPercent || hasReset;
}

// Selects up to two primary quota windows for compact switcher display, preferring main plan buckets.
export function selectPrimarySwitcherQuotaWindows(
  windows: readonly QuotaWindowSlot[] | null | undefined,
): QuotaWindowSlot[] {
  if (!windows || windows.length === 0) return [];
  const valid = windows.filter(isDisplayableQuotaSlot);
  if (valid.length === 0) return [];

  const primaries = valid.filter((slot) =>
    PRIMARY_QUOTA_WINDOW_IDS.has(slot.windowId.trim().toLowerCase()),
  );
  const ordered = primaries.length > 0 ? primaries : valid;
  return ordered.slice(0, MAX_SWITCHER_QUOTA_SLOTS);
}

// Converts a clamped used percentage into a whole-number remaining quota percentage.
export function formatQuotaRemainingPercent(
  usedPercent: number | null | undefined,
): number | null {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) {
    return null;
  }
  return 100 - clamp(Math.round(usedPercent), 0, 100);
}

// Finds the highest-usage primary quota window at or above the fixed 90% threshold, if any.
export function findHighUsageQuotaWindow(
  windows: readonly QuotaWindowSlot[] | null | undefined,
): HighQuotaUsageMatch | null {
  const candidates = selectPrimarySwitcherQuotaWindows(windows);
  let worst: { slot: QuotaWindowSlot; rawUsed: number } | null = null;

  for (const slot of candidates) {
    if (
      typeof slot.usedPercent !== "number" ||
      !Number.isFinite(slot.usedPercent)
    ) {
      continue;
    }
    const clampedUsed = clamp(slot.usedPercent, 0, 100);
    if (clampedUsed < QUOTA_HIGH_USAGE_THRESHOLD_PERCENT) continue;
    if (!worst || clampedUsed > worst.rawUsed) {
      worst = { slot, rawUsed: clampedUsed };
    }
  }

  if (!worst) return null;
  const roundedUsed = clamp(Math.round(worst.rawUsed), 0, 100);
  return {
    window: worst.slot,
    usedPercent: roundedUsed,
    remainingPercent: 100 - roundedUsed,
  };
}
