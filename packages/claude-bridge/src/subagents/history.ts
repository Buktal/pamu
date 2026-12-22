/**
 * Bounded fallback history hydration for Claude Code native subagents via SDK `getSubagentMessages`.
 * Invoked only when a subagent settles without having streamed live nested `parent_tool_use_id`
 * frames, projecting assistant text and raw tool call payloads onto `subagentItemDelta` events.
 */
import { getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";
import { type BridgeEvent, emit, session } from "@/state";
import { asRecord, compactTitle, formatPayload } from "@/util";

const MAX_HYDRATED_SUBAGENT_MESSAGES = 100;

// Projects one hydrated SDK assistant message onto bounded `subagentItemDelta` trace events.
function emitHydratedAssistantBlocks(
  turnId: string,
  nativeSubagentId: string,
  messageIndex: number,
  content: unknown[],
): number {
  let emittedCount = 0;
  for (let blockIdx = 0; blockIdx < content.length; blockIdx++) {
    const block = asRecord(content[blockIdx]);
    if (!block) continue;
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      emit({
        type: "subagentItemDelta",
        turnId,
        delta: {
          nativeSubagentId,
          itemId: `hydrated-text:${messageIndex}:${blockIdx}`,
          kind: "assistant_text",
          title: null,
          rawToolName: null,
          rawInput: null,
          status: null,
          textDelta: block.text,
          inputPreview: null,
          outputDelta: null,
          error: null,
          completed: true,
        },
      } satisfies BridgeEvent);
      emittedCount += 1;
    } else if (
      block.type === "tool_use" &&
      typeof block.name === "string" &&
      typeof block.id === "string"
    ) {
      const inputRecord = asRecord(block.input) ?? null;
      emit({
        type: "subagentItemDelta",
        turnId,
        delta: {
          nativeSubagentId,
          itemId: `tool:${block.id}`,
          kind: "tool_call",
          title: compactTitle(block.name),
          rawToolName: block.name,
          rawInput: inputRecord,
          status: "completed",
          textDelta: null,
          inputPreview: formatPayload(inputRecord),
          outputDelta: null,
          error: null,
          completed: true,
        },
      } satisfies BridgeEvent);
      emittedCount += 1;
    }
  }
  return emittedCount;
}

// Fetches bounded subagent history from Claude's native session store when live nested frames were absent.
export async function hydrateClaudeSubagentHistory(
  turnId: string,
  nativeSubagentId: string,
  agentId: string,
): Promise<boolean> {
  const sessionId = session();
  if (!sessionId || !agentId.trim()) return false;
  try {
    const messages = await getSubagentMessages(sessionId, agentId, {
      dir: process.cwd(),
      limit: MAX_HYDRATED_SUBAGENT_MESSAGES,
    });
    if (!Array.isArray(messages) || messages.length === 0) return false;
    let emittedTotal = 0;
    for (let i = 0; i < messages.length; i++) {
      const msg = asRecord(messages[i]);
      if (msg?.type !== "assistant") continue;
      const inner = asRecord(msg.message);
      if (!inner || !Array.isArray(inner.content)) continue;
      emittedTotal += emitHydratedAssistantBlocks(
        turnId,
        nativeSubagentId,
        i,
        inner.content,
      );
    }
    return emittedTotal > 0;
  } catch {
    return false;
  }
}
