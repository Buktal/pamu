/**
 * Bounded history hydration for Claude Code native subagents via SDK `getSubagentMessages`.
 * Runs both throttled during active heartbeats and unconditionally on subagent settlement,
 * projecting thinking, assistant text, and paired tool_use/tool_result blocks idempotently.
 */
import { getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";
import { LRUCache } from "lru-cache";
import type { BridgeEvent } from "@/state";
import {
  asRecord,
  compactTitle,
  extractToolResultText,
  formatPayload,
} from "@/util";
import {
  MAX_HYDRATED_SUBAGENT_MESSAGES,
  MAX_SUBAGENT_HYDRATED_KEYS,
} from "./bounds";
import {
  emitSubagentFinalSummaryFallback,
  emitSubagentItemDelta,
  isTerminalSubagentStatus,
} from "./protocol";
import { deriveSubagentToolTitle, type TrackedSubagent } from "./streamItems";

export interface SubagentHydrationState {
  hydratedKeys: LRUCache<string, true>;
  knownToolIds: ReadonlySet<string>;
  completedToolIds?: ReadonlySet<string>;
  emittedAssistantText: boolean;
  latestSummary?: string | null;
}

export interface SubagentHydrationResult {
  emittedCount: number;
  emittedAssistantText: boolean;
  latestSummary: string | null;
}

interface PairedToolResult {
  isError: boolean;
  outputText: string;
}

// Collects `tool_result` blocks from hydrated user messages keyed by `tool_use_id`.
function collectHydratedToolResults(
  messages: unknown[],
): Map<string, PairedToolResult> {
  const results = new Map<string, PairedToolResult>();
  for (const rawMsg of messages) {
    const msg = asRecord(rawMsg);
    if (msg?.type !== "user") continue;
    const inner = asRecord(msg.message);
    if (!inner || !Array.isArray(inner.content)) continue;
    for (const rawBlock of inner.content) {
      const block = asRecord(rawBlock);
      if (
        !block ||
        (block.type !== "tool_result" && block.type !== "mcp_tool_result")
      ) {
        continue;
      }
      const callId =
        typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (!callId) continue;
      results.set(callId, {
        isError: block.is_error === true,
        outputText: extractToolResultText(block.content),
      });
    }
  }
  return results;
}

// Projects one hydrated SDK assistant message onto idempotent `subagentItemDelta` trace events.
function emitHydratedAssistantBlocks(params: {
  emit: (event: BridgeEvent) => void;
  turnId: string;
  nativeSubagentId: string;
  messageIndex: number;
  content: unknown[];
  toolResults: ReadonlyMap<string, PairedToolResult>;
  state: SubagentHydrationState;
  settleOpenTools: boolean;
}): { emitted: number; emittedText: boolean; latestSummary: string | null } {
  const {
    emit,
    turnId,
    nativeSubagentId,
    messageIndex,
    content,
    toolResults,
    state,
    settleOpenTools,
  } = params;
  let emitted = 0;
  let emittedText = false;
  let latestSummary: string | null = null;

  for (let blockIdx = 0; blockIdx < content.length; blockIdx++) {
    const block = asRecord(content[blockIdx]);
    if (!block) continue;
    if (
      block.type === "thinking" &&
      typeof block.thinking === "string" &&
      block.thinking.trim()
    ) {
      const key = `hydrated-thinking:${messageIndex}:${blockIdx}`;
      if (state.hydratedKeys.has(key)) continue;
      state.hydratedKeys.set(key, true);
      emitSubagentItemDelta(emit, turnId, nativeSubagentId, {
        itemId: key,
        kind: "reasoning",
        textDelta: block.thinking,
        completed: true,
      });
      latestSummary = compactTitle(block.thinking);
      emitted += 1;
    } else if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      const key = `hydrated-text:${messageIndex}:${blockIdx}`;
      if (state.hydratedKeys.has(key)) continue;
      state.hydratedKeys.set(key, true);
      emitSubagentItemDelta(emit, turnId, nativeSubagentId, {
        itemId: key,
        kind: "assistant_text",
        textDelta: block.text,
        completed: true,
      });
      state.emittedAssistantText = true;
      emittedText = true;
      latestSummary = compactTitle(block.text);
      emitted += 1;
    } else if (
      block.type === "tool_use" &&
      typeof block.name === "string" &&
      typeof block.id === "string"
    ) {
      if (state.completedToolIds?.has(block.id)) continue;
      const result = toolResults.get(block.id);
      const isDone = Boolean(result) || settleOpenTools;
      const key = isDone
        ? `hydrated-tool-done:${block.id}`
        : `hydrated-tool-start:${block.id}`;
      if (!isDone && state.hydratedKeys.has(`hydrated-tool-done:${block.id}`)) {
        continue;
      }
      if (state.hydratedKeys.has(key)) continue;
      if (!result && state.knownToolIds.has(block.id) && !settleOpenTools) {
        continue;
      }
      state.hydratedKeys.set(key, true);
      const inputRecord = asRecord(block.input) ?? null;
      const title = deriveSubagentToolTitle(block.name, inputRecord);
      emitSubagentItemDelta(emit, turnId, nativeSubagentId, {
        itemId: `tool:${block.id}`,
        kind: "tool_call",
        title,
        rawToolName: block.name,
        rawInput: inputRecord,
        status: result?.isError ? "failed" : isDone ? "completed" : "running",
        inputPreview: formatPayload(inputRecord),
        outputDelta:
          result && !result.isError && result.outputText
            ? result.outputText
            : null,
        error: result?.isError ? result.outputText || "工具调用失败" : null,
        completed: isDone,
      });
      latestSummary = title;
      emitted += 1;
    }
  }
  return { emitted, emittedText, latestSummary };
}

export interface HydrateSubagentHistoryOptions {
  emit: (event: BridgeEvent) => void;
  sessionId: string | undefined;
  cwd: string;
  getSubagentMessagesFn?: typeof getSubagentMessages;
  turnId: string;
  nativeSubagentId: string;
  agentId: string;
  isTurnStillActive?: () => boolean;
  state?: SubagentHydrationState;
  settleOpenTools?: boolean;
}

// Fetches bounded subagent history from Claude's native session store and projects unseen trace blocks.
export async function hydrateClaudeSubagentHistory(
  options: HydrateSubagentHistoryOptions,
): Promise<SubagentHydrationResult> {
  const empty: SubagentHydrationResult = {
    emittedCount: 0,
    emittedAssistantText: false,
    latestSummary: null,
  };
  const {
    emit,
    sessionId,
    cwd,
    getSubagentMessagesFn = getSubagentMessages,
    turnId,
    nativeSubagentId,
    agentId,
    isTurnStillActive = () => true,
    state,
    settleOpenTools = false,
  } = options;
  if (!sessionId || !agentId.trim() || !isTurnStillActive()) return empty;
  const hydrationState: SubagentHydrationState = state ?? {
    hydratedKeys: new LRUCache<string, true>({
      max: MAX_SUBAGENT_HYDRATED_KEYS,
    }),
    knownToolIds: new Set<string>(),
    emittedAssistantText: false,
  };
  try {
    const messages = await getSubagentMessagesFn(sessionId, agentId, {
      dir: cwd,
      limit: MAX_HYDRATED_SUBAGENT_MESSAGES,
    });
    if (!isTurnStillActive()) return empty;
    if (!Array.isArray(messages) || messages.length === 0) return empty;
    const toolResults = collectHydratedToolResults(messages);
    let emittedTotal = 0;
    let emittedAssistantText = false;
    let latestSummary: string | null = null;
    for (let i = 0; i < messages.length; i++) {
      if (!isTurnStillActive()) return empty;
      const msg = asRecord(messages[i]);
      if (msg?.type !== "assistant") continue;
      const inner = asRecord(msg.message);
      if (!inner || !Array.isArray(inner.content)) continue;
      const batch = emitHydratedAssistantBlocks({
        emit,
        turnId,
        nativeSubagentId,
        messageIndex: i,
        content: inner.content,
        toolResults,
        state: hydrationState,
        settleOpenTools,
      });
      emittedTotal += batch.emitted;
      emittedAssistantText = emittedAssistantText || batch.emittedText;
      if (batch.latestSummary) latestSummary = batch.latestSummary;
    }
    return {
      emittedCount: emittedTotal,
      emittedAssistantText,
      latestSummary,
    };
  } catch {
    return empty;
  }
}

export interface RunTrackedSubagentHydrationOptions {
  entry: TrackedSubagent;
  agentId: string;
  turnId: string;
  isFinal: boolean;
  sessionId: string | undefined;
  cwd: string;
  getSubagentMessagesFn?: typeof getSubagentMessages;
  emit: (event: BridgeEvent) => void;
  isTurnStillActive: () => boolean;
  onDirty: () => void;
}

// Runs bounded history hydration for a tracked subagent, mutating its projection state and emitting final fallback text.
export async function runTrackedSubagentHydration(
  options: RunTrackedSubagentHydrationOptions,
): Promise<void> {
  const {
    entry,
    agentId,
    turnId,
    isFinal,
    sessionId,
    cwd,
    getSubagentMessagesFn,
    emit,
    isTurnStillActive,
    onDirty,
  } = options;
  const knownToolIds = new Set<string>(entry.toolMeta.keys());
  const completedToolIds = new Set<string>();
  for (const [toolId, meta] of entry.toolMeta.entries()) {
    if (meta.completed) completedToolIds.add(toolId);
  }
  const isHydrationValid = () =>
    isTurnStillActive() && (isFinal || !isTerminalSubagentStatus(entry.status));
  const result = await hydrateClaudeSubagentHistory({
    emit,
    sessionId,
    cwd,
    getSubagentMessagesFn,
    turnId,
    nativeSubagentId: entry.nativeSubagentId,
    agentId,
    isTurnStillActive: isHydrationValid,
    state: {
      hydratedKeys: entry.hydratedKeys,
      knownToolIds,
      completedToolIds,
      emittedAssistantText: entry.emittedAssistantText,
    },
    settleOpenTools: isFinal,
  });
  if (!isHydrationValid()) return;
  let dirty = false;
  if (result.emittedCount > 0) {
    entry.hasDetailedStream = true;
    dirty = true;
  }
  if (result.emittedAssistantText) {
    entry.emittedAssistantText = true;
  }
  if (
    result.latestSummary &&
    !isFinal &&
    !isTerminalSubagentStatus(entry.status)
  ) {
    entry.currentStepSummary = result.latestSummary;
    dirty = true;
  }
  if (isFinal && emitSubagentFinalSummaryFallback(emit, turnId, entry)) {
    if (entry.finalResultText) {
      entry.currentStepSummary = compactTitle(entry.finalResultText);
    }
    dirty = true;
  }
  if (dirty && isHydrationValid()) {
    onDirty();
  }
}
