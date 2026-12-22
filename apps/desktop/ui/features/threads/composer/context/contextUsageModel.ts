/**
 * Shared context-usage ring model types and compact token count formatting helpers
 * consumed by both ContextUsageButton and ContextUsageCardBody without circular imports.
 */

export type ComposerCompactionState = "idle" | "queued" | "running";

export interface ContextUsageRingModel {
  ratio: number | null;
  percent: number | null;
  tone: "normal" | "warning" | "critical" | "pending";
}

// Formats token counts concisely using K/M suffixes while keeping sub-thousand values exact.
export function formatCompactTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`;
  }
  return String(safe);
}
