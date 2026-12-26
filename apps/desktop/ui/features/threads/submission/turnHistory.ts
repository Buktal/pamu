/**
 * Prompt history recall helpers and assistant turn Markdown extraction for thread navigation
 * and composer recall workflows.
 */

import type { Turn } from "@pamu/contracts";
import { projectAssistantCodeComments } from "@/lib/code-comments";

// Steps through chronological user prompt history on ArrowUp / ArrowDown in an empty composer.
export function stepPromptHistory(
  history: readonly string[],
  cursor: number | null,
  direction: "up" | "down",
): { cursor: number | null; text: string } {
  if (history.length === 0) {
    return { cursor: null, text: "" };
  }
  if (direction === "up") {
    const nextCursor =
      cursor === null ? history.length - 1 : Math.max(0, cursor - 1);
    return { cursor: nextCursor, text: history[nextCursor] ?? "" };
  }
  if (cursor === null) {
    return { cursor: null, text: "" };
  }
  const nextCursor = cursor + 1;
  if (nextCursor >= history.length) {
    return { cursor: null, text: "" };
  }
  return { cursor: nextCursor, text: history[nextCursor] ?? "" };
}

// Extracts deduplicated chronological user prompts from loaded standard turns for ↑/↓ history recall.
export function buildThreadPromptHistory(turns: readonly Turn[]): string[] {
  const result: string[] = [];
  for (const turn of turns) {
    if (turn.kind === "compaction") continue;
    const trimmed = turn.prompt.trim();
    if (!trimmed) continue;
    if (result[result.length - 1] !== trimmed) {
      result.push(trimmed);
    }
  }
  return result;
}

// Joins visible assistant Markdown text segments from a single turn for one-click Copy Markdown.
export function extractAssistantTurnMarkdown(turn: Turn): string {
  const chunks: string[] = [];
  for (const item of turn.items) {
    if (item.kind === "assistant_text") {
      const visible = projectAssistantCodeComments(item.text, {
        streaming: false,
      }).visibleText.trim();
      if (visible.length > 0) {
        chunks.push(visible);
      }
    }
  }
  if (chunks.length > 0) {
    return chunks.join("\n\n");
  }
  return turn.response
    ? projectAssistantCodeComments(turn.response, {
        streaming: false,
      }).visibleText.trim()
    : "";
}
