// Shared subagent payload helpers and normalized `subagentItemDelta` emitter for tracker and history hydration.
import type { BridgeEvent } from "@/state";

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

// Emits a normalized `subagentItemDelta` bridge event through the injected session emitter.
export function emitSubagentItemDelta(
  emit: (event: BridgeEvent) => void,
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
