// Shared subagent payload helpers and normalized `subagentItemDelta` emitter for tracker and history hydration.
import { type BridgeEvent, emit } from "@/state";
import { asRecord, formatPayload } from "@/util";

const MAX_PROMPT_PREVIEW_CHARS = 512;

export interface SubagentItemDeltaPatch {
  itemId: string;
  kind:
    | "assistant_text"
    | "reasoning"
    | "tool_call"
    | "plan_update"
    | "failure";
  title?: string | null;
  rawToolName?: string | null;
  rawInput?: Record<string, unknown> | null;
  status?: "running" | "completed" | "failed" | null;
  textDelta?: string | null;
  inputPreview?: string | null;
  outputDelta?: string | null;
  error?: string | null;
  completed?: boolean;
}

// Emits a normalized `subagentItemDelta` bridge event with null defaults for omitted fields.
export function emitSubagentItemDelta(
  turnId: string,
  nativeSubagentId: string,
  patch: SubagentItemDeltaPatch,
): void {
  emit({
    type: "subagentItemDelta",
    turnId,
    delta: {
      nativeSubagentId,
      itemId: patch.itemId,
      kind: patch.kind,
      title: patch.title ?? null,
      rawToolName: patch.rawToolName ?? null,
      rawInput: patch.rawInput ?? null,
      status: patch.status ?? null,
      textDelta: patch.textDelta ?? null,
      inputPreview: patch.inputPreview ?? null,
      outputDelta: patch.outputDelta ?? null,
      error: patch.error ?? null,
      completed: patch.completed ?? false,
    },
  } satisfies BridgeEvent);
}

// Truncates a prompt string into a concise single-paragraph preview.
export function buildPromptPreview(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= MAX_PROMPT_PREVIEW_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1)}…`;
}

// Extracts readable string content from a nested Anthropic `tool_result` block payload.
export function extractNestedToolResultText(content: unknown): string {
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
