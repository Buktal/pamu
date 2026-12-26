// Turn state machine: start/finish events, text/reasoning block accumulation, tool tracking,
// delta deduplication, and per-turn usage/rate-limit extraction.
import type { QuotaWindowSlot, TurnUsageReport } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { type BridgeRawFailure, dismissRequests, emit, runtime } from "@/state";
import { asRecord } from "@/util";
import { ClaudeMessageBlockDeduper } from "./blockDeduper";
import type { ClaudeMessageUsageLike } from "./compaction";
import type { StreamBlockState, TrackedToolCall } from "./structured";

export type Outcome = {
  status: "completed" | "interrupted" | "failed";
  error?: string;
  failure?: BridgeRawFailure | null;
};

/** Upper bound on leading prefix characters retained per text/reasoning block for deduplication. */
export const MAX_BLOCK_PREFIX_CHARS = 64 * 1024;
/** Upper bound on in-memory streamed reasoning text retained per block for deduplication (64 KiB). */
export const MAX_REASONING_BUFFER_CHARS = 64 * 1024;
/** Upper bound on per-turn tracked text, reasoning, tool, and stream block entries. */
export const MAX_TURN_TRACKED_ENTRIES = 512;

export type BoundedBlockTrack = {
  prefix: string;
  emittedChars: number;
};

// Appends `text` into a bounded prefix track without growing memory past `maxChars`.
export function appendBoundedBlockTrack(
  prev: BoundedBlockTrack | undefined,
  text: string,
  maxChars: number = MAX_BLOCK_PREFIX_CHARS,
): BoundedBlockTrack {
  let prefix = prev?.prefix ?? "";
  if (prefix.length < maxChars) {
    prefix += text.slice(0, maxChars - prefix.length);
  }
  return {
    prefix,
    emittedChars: (prev?.emittedChars ?? 0) + text.length,
  };
}

// Computes the unseen suffix of a cumulative block snapshot against a bounded prefix track.
export function diffBoundedBlockTrack(
  prev: BoundedBlockTrack | undefined,
  fullText: string,
): string {
  if (!prev) return fullText;
  if (fullText.startsWith(prev.prefix) && fullText.length > prev.emittedChars) {
    return fullText.slice(prev.emittedChars);
  }
  return "";
}

/** Last merged streaming usage frame tied to one Anthropic assistant message ID. */
export type TurnStreamUsage = {
  messageId: string;
  usage: ClaudeMessageUsageLike;
};

export type Turn = {
  id: string;
  isCompaction: boolean;
  started: boolean;
  stopping: boolean;
  writing: boolean;
  messageId?: string;
  lastAssistantModel?: string;
  lastAssistantError?: string;
  lastAssistantContextTokens?: number;
  streamUsage: TurnStreamUsage | null;
  lastRateLimitResetAtMs?: number;
  lastRateLimitRetryAfterMs?: number;
  blocks: LRUCache<string, BoundedBlockTrack>;
  reasoningBlocks: LRUCache<string, BoundedBlockTrack>;
  completedReasoning: LRUCache<string, true>;
  streamBlocks: LRUCache<number, StreamBlockState>;
  blockDeduper: ClaudeMessageBlockDeduper;
  toolCalls: LRUCache<string, TrackedToolCall>;
};

// Creates a fresh turn state container keyed by the Pamu turn ID.
export function createTurn(id: string, isCompaction = false): Turn {
  return {
    id,
    isCompaction,
    started: false,
    stopping: false,
    writing: false,
    streamUsage: null,
    blocks: new LRUCache({ max: MAX_TURN_TRACKED_ENTRIES }),
    reasoningBlocks: new LRUCache({ max: MAX_TURN_TRACKED_ENTRIES }),
    completedReasoning: new LRUCache({ max: MAX_TURN_TRACKED_ENTRIES }),
    streamBlocks: new LRUCache({ max: MAX_TURN_TRACKED_ENTRIES }),
    blockDeduper: new ClaudeMessageBlockDeduper(MAX_TURN_TRACKED_ENTRIES),
    toolCalls: new LRUCache({ max: MAX_TURN_TRACKED_ENTRIES }),
  };
}

// Emits turnStarted only on the first real output; arrival of the start command does not count as started.
export function markStarted(turn: Turn) {
  if (!turn.started) {
    turn.started = true;
    emit({ type: "turnStarted", turnId: turn.id });
  }
}

// Closes the current turn: settles interactions and emits turnFinished.
export function finish(outcome: Outcome) {
  const turn = runtime.active;
  if (!turn) return;
  runtime.active = undefined;
  runtime.compaction.clearTurn();
  runtime.subagents.clearTurn();
  dismissRequests();
  const rawFailure = outcome.status === "failed" ? outcome.failure : null;
  emit({
    type: "turnFinished",
    turnId: turn.id,
    status: outcome.status,
    error: outcome.error ?? null,
    rawErrorCode: rawFailure?.rawErrorCode ?? null,
    rawErrorMessage: rawFailure?.rawErrorMessage ?? outcome.error ?? null,
    rawErrorDetail: rawFailure?.rawErrorDetail ?? null,
    resetAtMs: rawFailure?.resetAtMs ?? null,
    retryAfterMs: rawFailure?.retryAfterMs ?? null,
  });
}

// Emits a text delta on standard turns, or captures summary text on manual compaction turns.
export function writeText(turn: Turn, text: string) {
  if (!text) return;
  markStarted(turn);
  turn.writing = true;
  if (turn.isCompaction) {
    runtime.compaction.appendManualSummary(text);
    return;
  }
  emit({ type: "textDelta", turnId: turn.id, text });
}

// Accumulates a text block under a 64 KiB prefix cap and emits the newly added part as a delta.
export function addBlockText(turn: Turn, key: string, text: string) {
  if (!text) return;
  turn.blocks.set(key, appendBoundedBlockTrack(turn.blocks.get(key), text));
  writeText(turn, text);
}

/** Cumulative per-model snapshot tracked on a streaming Claude `QueryRun` for per-turn diffing. */
export type ClaudeModelUsageSnapshot = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
};

// Reads a finite non-negative integer token counter from an unknown JSON field.
function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

// Reads a finite non-negative float USD amount from an unknown JSON field.
function nonNegFloat(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

// Normalizes epoch seconds/milliseconds or ISO strings into epoch milliseconds.
function normalizeEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    if (value >= 1_000_000_000_000) return Math.round(value);
    if (value >= 1_000_000_000) return Math.round(value * 1_000);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return undefined;
}

// Extracts optional rate-limit reset timing from an SDK `rate_limit_event` message.
export function extractClaudeRateLimitTiming(message: unknown): {
  resetAtMs?: number;
  retryAfterMs?: number;
} | null {
  const rec = asRecord(message);
  if (rec?.type !== "rate_limit_event") return null;
  const info = asRecord(rec.rate_limit_info) ?? rec;
  const resetAtMs =
    normalizeEpochMs(info.resetsAt) ??
    normalizeEpochMs(info.resets_at) ??
    normalizeEpochMs(info.resetAt);
  const retryAfterMs =
    nonNegInt(info.retryAfterMs) ||
    nonNegInt(info.retry_after_ms) ||
    (nonNegFloat(info.retryAfter) > 0
      ? Math.round(nonNegFloat(info.retryAfter) * 1_000)
      : 0);
  return {
    resetAtMs,
    retryAfterMs: retryAfterMs > 0 ? retryAfterMs : undefined,
  };
}

// Formats a Claude SDK `rateLimitType` identifier into a concise quota window label.
function formatClaudeQuotaLabel(windowId: string): string {
  switch (windowId) {
    case "five_hour":
      return "5h";
    case "seven_day":
      return "7d";
    case "seven_day_sonnet":
      return "7d Sonnet";
    case "seven_day_opus":
      return "7d Opus";
    default:
      return windowId;
  }
}

// Extracts passive in-band `QuotaWindowSlot` updates from an SDK `rate_limit_event` message.
export function extractClaudeQuotaWindows(message: unknown): QuotaWindowSlot[] {
  const rec = asRecord(message);
  if (rec?.type !== "rate_limit_event") return [];
  const info = asRecord(rec.rate_limit_info) ?? rec;
  const rawType =
    typeof info.rateLimitType === "string"
      ? info.rateLimitType
      : typeof info.rate_limit_type === "string"
        ? info.rate_limit_type
        : "session";
  const windowId = rawType.trim() || "session";
  const resetAtMs =
    normalizeEpochMs(info.resetsAt) ??
    normalizeEpochMs(info.resets_at) ??
    normalizeEpochMs(info.resetAt) ??
    null;

  const rawPercent =
    typeof info.utilization === "number" && Number.isFinite(info.utilization)
      ? info.utilization <= 1
        ? info.utilization * 100
        : info.utilization
      : typeof info.usedPercent === "number" &&
          Number.isFinite(info.usedPercent)
        ? info.usedPercent
        : typeof info.used_percent === "number" &&
            Number.isFinite(info.used_percent)
          ? info.used_percent
          : null;
  const usedPercent =
    rawPercent !== null ? Math.min(100, Math.max(0, rawPercent)) : null;

  if (usedPercent === null && resetAtMs === null) return [];
  return [
    {
      windowId,
      label: formatClaudeQuotaLabel(windowId),
      usedPercent,
      resetAtMs,
    },
  ];
}

// Diffs cumulative `modelUsage` entries against previous QueryRun snapshots into a TurnUsageReport.
function diffClaudeModelUsage(
  modelUsageRec: Record<string, unknown>,
  fallbackModelId: string | undefined,
  durationMs: number | null,
  previousSnapshots: Map<string, ClaudeModelUsageSnapshot>,
): TurnUsageReport | null {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let costDelta = 0;
  let hasKnownCost = false;
  let dominantModel: string | null = null;
  let dominantTokens = -1;

  for (const [modelId, rawEntry] of Object.entries(modelUsageRec)) {
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const cacheCreation = asRecord(entry.cacheCreation);
    const cacheWriteFromSub =
      nonNegInt(cacheCreation?.ephemeral_5m_input_tokens) +
      nonNegInt(cacheCreation?.ephemeral_1h_input_tokens);
    const curr: ClaudeModelUsageSnapshot = {
      inputTokens: nonNegInt(entry.inputTokens),
      outputTokens: nonNegInt(entry.outputTokens),
      cacheReadTokens: nonNegInt(entry.cacheReadInputTokens),
      cacheWriteTokens:
        nonNegInt(entry.cacheCreationInputTokens) || cacheWriteFromSub,
      reasoningTokens:
        nonNegInt(entry.thinkingTokens) || nonNegInt(entry.reasoningTokens),
      costUsd: nonNegFloat(entry.costUSD),
    };
    const prev = previousSnapshots.get(modelId);
    const dIn = Math.max(0, curr.inputTokens - (prev?.inputTokens ?? 0));
    const dOut = Math.max(0, curr.outputTokens - (prev?.outputTokens ?? 0));
    const dRead = Math.max(
      0,
      curr.cacheReadTokens - (prev?.cacheReadTokens ?? 0),
    );
    const dWrite = Math.max(
      0,
      curr.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0),
    );
    const dReason = Math.max(
      0,
      curr.reasoningTokens - (prev?.reasoningTokens ?? 0),
    );
    const dCost = Math.max(0, curr.costUsd - (prev?.costUsd ?? 0));
    previousSnapshots.set(modelId, curr);

    const entryTotal = dIn + dOut + dRead + dWrite + dReason;
    if (entryTotal > dominantTokens) {
      dominantTokens = entryTotal;
      dominantModel = modelId;
    }
    inputTokens += dIn;
    outputTokens += dOut;
    cacheReadTokens += dRead;
    cacheWriteTokens += dWrite;
    reasoningTokens += dReason;

    const costBasis =
      typeof entry.costBasis === "string" ? entry.costBasis.toLowerCase() : "";
    if (dCost > 0 && costBasis !== "unpriced" && costBasis !== "unknown") {
      costDelta += dCost;
      hasKnownCost = true;
    }
  }

  const total =
    inputTokens +
    outputTokens +
    cacheReadTokens +
    cacheWriteTokens +
    reasoningTokens;
  if (total === 0 && !hasKnownCost) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    modelId: dominantModel ?? fallbackModelId ?? null,
    providerReportedCostUsd: hasKnownCost ? costDelta : null,
    durationMs,
  };
}

// Diffs cumulative Claude `modelUsage` across turns in the same QueryRun into a non-overlapping
// five-bucket `TurnUsageReport`, falling back to `message.usage` when `modelUsage` is absent.
export function extractClaudeTurnUsage(params: {
  modelUsage: unknown;
  fallbackUsage: unknown;
  durationMs: unknown;
  fallbackModelId?: string;
  previousSnapshots: Map<string, ClaudeModelUsageSnapshot>;
}): TurnUsageReport | null {
  const durationMs = nonNegInt(params.durationMs) || null;
  const modelUsageRec = asRecord(params.modelUsage);
  if (modelUsageRec && Object.keys(modelUsageRec).length > 0) {
    return diffClaudeModelUsage(
      modelUsageRec,
      params.fallbackModelId,
      durationMs,
      params.previousSnapshots,
    );
  }

  const u = asRecord(params.fallbackUsage);
  if (!u) return null;
  const inputTokens = nonNegInt(u.input_tokens);
  const outputTokens = nonNegInt(u.output_tokens);
  const cacheReadTokens = nonNegInt(u.cache_read_input_tokens);
  const cacheWriteTokens = nonNegInt(u.cache_creation_input_tokens);
  const reasoningTokens =
    nonNegInt(u.thinking_tokens) || nonNegInt(u.reasoning_tokens);
  const total =
    inputTokens +
    outputTokens +
    cacheReadTokens +
    cacheWriteTokens +
    reasoningTokens;
  if (total === 0) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    modelId: params.fallbackModelId ?? null,
    providerReportedCostUsd: null,
    durationMs,
  };
}
