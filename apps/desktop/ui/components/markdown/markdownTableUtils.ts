/**
 * Pure utilities for GFM table Markdown serialization and horizontal overflow edge-shadow calculation.
 */

export type HorizontalEdgeShadowState = "none" | "left" | "right" | "both";

// Collapses interior whitespace and escapes Markdown table cell delimiters cleanly.
function formatMarkdownTableCell(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
}

// Serializes extracted table rows (header row first) into a valid GFM Markdown table string.
export function buildMarkdownTableText(
  rows: readonly (readonly string[])[],
): string {
  if (rows.length === 0) return "";
  const columnCount = Math.max(...rows.map((row) => row.length), 1);
  const normalized = rows.map((row) =>
    Array.from({ length: columnCount }, (_, index) =>
      formatMarkdownTableCell(row[index] ?? ""),
    ),
  );
  const header = normalized[0] ?? [];
  const separator = Array.from({ length: columnCount }, () => "---");
  const body = normalized.slice(1);
  return [header, separator, ...body]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

// Determines which left/right edge scroll shadows should appear for a horizontally scrollable table container.
export function computeHorizontalEdgeShadow(metrics: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): HorizontalEdgeShadowState {
  const maxScrollLeft = metrics.scrollWidth - metrics.clientWidth;
  if (maxScrollLeft <= 1) return "none";
  const hasHiddenLeft = metrics.scrollLeft > 1;
  const hasHiddenRight = metrics.scrollLeft < maxScrollLeft - 1;
  if (hasHiddenLeft && hasHiddenRight) return "both";
  if (hasHiddenLeft) return "left";
  if (hasHiddenRight) return "right";
  return "none";
}
