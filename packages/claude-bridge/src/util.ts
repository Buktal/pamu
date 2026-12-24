// Minimal generic JSON and string helpers shared across Claude bridge modules.

const MAX_TITLE_CHARS = 120;

// Narrowly checks whether an unknown value is a plain JSON object record.
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Collapses whitespace and truncates a display title to a concise single line.
export function compactTitle(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_TITLE_CHARS)}...`;
}

// Formats a structured JSON value into a readable string payload, omitting empty values.
export function formatPayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.length > 0 ? value : null;
  try {
    const formatted = JSON.stringify(value, null, 2);
    return formatted && formatted !== "{}" ? formatted : null;
  } catch {
    return String(value);
  }
}

// Extracts readable text from an Anthropic `tool_result` content field (string or content block array).
export function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return formatPayload(content) ?? "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    if (record.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    } else if (typeof record.content === "string") {
      parts.push(record.content);
    } else {
      const formatted = formatPayload(record);
      if (formatted) parts.push(formatted);
    }
  }
  return parts.join("\n").trim();
}
