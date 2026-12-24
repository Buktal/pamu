/**
 * Claude Code native context compaction state machine and context-window usage extractor.
 * Translates SDK `status: compacting`, `compact_boundary`, and `compact_result` messages into
 * deduplicated `CompactionStarted` / `CompactionCompleted` / `CompactionFailed` provider events,
 * tolerating out-of-order boundary/result arrival and tracking live context token consumption.
 */
import type {
  CompactionTrigger,
  ContextUsage,
  ProviderEvent,
} from "@pamu/contracts";

/** Minimal structural shape of Claude SDK system status and compact_boundary frames. */
export interface ClaudeCompactionSystemMessage {
  type: "system";
  subtype: string;
  status?: string | null;
  compact_result?: "success" | "failed";
  compact_error?: string;
  compact_metadata?: {
    trigger?: "manual" | "auto";
    pre_tokens?: number;
    post_tokens?: number;
    duration_ms?: number;
  };
  uuid?: string;
  session_id?: string;
}

/** Minimal structural shape of Anthropic per-message usage counters. */
export interface ClaudeMessageUsageLike {
  input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens?: number | null;
}

/** Minimal structural shape of Claude SDK per-model cumulative usage records. */
export interface ClaudeModelUsageLike {
  contextWindow?: number | null;
}

const MAX_COMPACTION_SUMMARY_CHARS = 64 * 1024;

interface ActiveCompactionCycle {
  started: boolean;
  settled: boolean;
  failed: boolean;
  trigger: CompactionTrigger;
  usage: ContextUsage | null;
  summaryChunks: string[];
  summaryChars: number;
}

// Formats the native Claude CLI `/compact` prompt with optional custom compaction instructions.
export function buildClaudeCompactPrompt(
  customInstructions: string | null | undefined,
): string {
  const trimmed = customInstructions?.trim() ?? "";
  return trimmed.length > 0 ? `/compact ${trimmed}` : "/compact";
}

// Extracts total active context tokens (`input + cache_creation + cache_read`) from a single assistant usage block.
export function extractAssistantContextTokens(
  usage: ClaudeMessageUsageLike | null | undefined,
): number | null {
  if (!usage) return null;
  const input = positiveFinite(usage.input_tokens) ?? 0;
  const cacheCreate = positiveFinite(usage.cache_creation_input_tokens) ?? 0;
  const cacheRead = positiveFinite(usage.cache_read_input_tokens) ?? 0;
  const total = input + cacheCreate + cacheRead;
  return total > 0 ? Math.trunc(total) : null;
}

// Extracts the largest valid positive `contextWindow` reported across `SDKResultMessage.modelUsage`.
export function extractModelContextWindow(
  modelUsage: Record<string, ClaudeModelUsageLike> | null | undefined,
): number | null {
  if (!modelUsage) return null;
  let best: number | null = null;
  for (const entry of Object.values(modelUsage)) {
    const windowSize = positiveFinite(entry?.contextWindow);
    if (windowSize !== null && (best === null || windowSize > best)) {
      best = Math.trunc(windowSize);
    }
  }
  return best;
}

// Returns a positive finite number or null when absent, NaN, infinite, or non-positive.
function positiveFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

type CompactionEvent = Extract<
  ProviderEvent,
  | { type: "compactionStarted" }
  | { type: "compactionCompleted" }
  | { type: "compactionFailed" }
  | { type: "contextUsageUpdated" }
>;

/**
 * Per-session compaction and context usage tracker shared across turns in one Claude bridge process.
 * Deduplicates out-of-order `compact_boundary` and `compact_result` frames so each compaction cycle
 * emits at most one terminal `compactionCompleted` or `compactionFailed` event.
 */
export class ClaudeCompactionTracker {
  private readonly emitEvent: (event: CompactionEvent) => void;
  private contextWindow: number | null = null;
  private turnId: string | null = null;
  private isManualCompactionTurn = false;
  private cycle: ActiveCompactionCycle | null = null;

  constructor(emitEvent: (event: CompactionEvent) => void) {
    this.emitEvent = emitEvent;
  }

  // Starts tracking compaction and usage events for a newly active Pamu turn.
  beginTurn(turnId: string, isManualCompactionTurn: boolean): void {
    this.turnId = turnId;
    this.isManualCompactionTurn = isManualCompactionTurn;
    this.cycle = isManualCompactionTurn
      ? {
          started: false,
          settled: false,
          failed: false,
          trigger: "manual",
          usage: null,
          summaryChunks: [],
          summaryChars: 0,
        }
      : null;
  }

  // Clears per-turn compaction state once the turn finishes while preserving the learned contextWindow.
  clearTurn(): void {
    this.turnId = null;
    this.isManualCompactionTurn = false;
    this.cycle = null;
  }

  // Updates the cached model context window size when reported by SDK `modelUsage`.
  recordContextWindow(contextWindow: number | null): void {
    const valid = positiveFinite(contextWindow);
    if (valid !== null) {
      this.contextWindow = Math.trunc(valid);
    }
  }

  // Returns the latest learned model context window size, if known.
  getContextWindow(): number | null {
    return this.contextWindow;
  }

  // Buffers bounded summary text produced during a manual `/compact` turn without emitting plain `textDelta`.
  appendManualSummary(text: string): void {
    if (!this.isManualCompactionTurn || !this.cycle) return;
    if (text.trim().length === 0) return;
    const remaining = MAX_COMPACTION_SUMMARY_CHARS - this.cycle.summaryChars;
    if (remaining <= 0) return;
    const chunk = text.slice(0, remaining);
    this.cycle.summaryChunks.push(chunk);
    this.cycle.summaryChars += chunk.length;
  }

  // Emits a `contextUsageUpdated` event for a non-compaction assistant/result usage observation.
  reportContextUsage(usedTokens: number | null): void {
    const valid = positiveFinite(usedTokens);
    if (valid === null || this.isManualCompactionTurn) return;
    this.emitEvent({
      type: "contextUsageUpdated",
      turnId: this.turnId,
      usage: {
        usedTokens: Math.trunc(valid),
        maxTokens: this.contextWindow,
      },
    });
  }

  // Consumes `status` and `compact_boundary` system frames; returns true when the frame was handled.
  consumeSystemMessage(message: ClaudeCompactionSystemMessage): boolean {
    if (message.type !== "system" || !this.turnId) return false;
    if (message.subtype === "status") {
      return this.handleStatusMessage(message);
    }
    if (message.subtype === "compact_boundary") {
      return this.handleCompactBoundary(message);
    }
    return false;
  }

  // Settles a manual `/compact` turn on SDK `result` success, combining boundary usage and captured summary.
  finishManualTurnSuccess(resultText: string | null | undefined): void {
    if (!this.isManualCompactionTurn || !this.turnId || !this.cycle) return;
    if (this.cycle.settled) return;
    if (resultText && this.cycle.summaryChunks.length === 0) {
      this.appendManualSummary(resultText);
    }
    this.ensureStarted("manual");
    const summary = this.collectSummary();
    this.cycle.settled = true;
    this.emitEvent({
      type: "compactionCompleted",
      turnId: this.turnId,
      summary,
      usage: this.cycle.usage,
    });
  }

  // Settles a manual `/compact` turn on SDK error/failure if not already settled by `compact_result: failed`.
  finishManualTurnFailure(message: string): void {
    if (!this.isManualCompactionTurn || !this.turnId || !this.cycle) return;
    if (this.cycle.settled) return;
    this.cycle.settled = true;
    this.cycle.failed = true;
    this.emitEvent({
      type: "compactionFailed",
      turnId: this.turnId,
      message: message.trim() || "Claude context compaction failed.",
    });
  }

  // Handles `system/status` frames carrying `status: 'compacting'` or `compact_result`.
  private handleStatusMessage(message: ClaudeCompactionSystemMessage): boolean {
    const isCompacting = message.status === "compacting";
    const hasResult =
      message.compact_result === "success" ||
      message.compact_result === "failed";
    if (!isCompacting && !hasResult) return false;

    if (isCompacting) {
      this.startFreshAutoCycleIfSettled();
      this.ensureStarted(this.isManualCompactionTurn ? "manual" : "auto");
    }

    if (message.compact_result === "failed") {
      this.emitFailureOnce(
        message.compact_error?.trim() || "Claude context compaction failed.",
      );
      return true;
    }

    if (message.compact_result === "success" && !this.isManualCompactionTurn) {
      this.settleAutoSuccessOnce();
    }
    return true;
  }

  // Handles `system/compact_boundary` frames, deduplicating against an earlier `compact_result`.
  private handleCompactBoundary(
    message: ClaudeCompactionSystemMessage,
  ): boolean {
    const rawTrigger = message.compact_metadata?.trigger;
    const trigger: CompactionTrigger = this.isManualCompactionTurn
      ? "manual"
      : rawTrigger === "manual"
        ? "manual"
        : "auto";
    const postTokens = positiveFinite(message.compact_metadata?.post_tokens);
    const usage: ContextUsage | null =
      postTokens !== null
        ? { usedTokens: Math.trunc(postTokens), maxTokens: this.contextWindow }
        : null;

    if (!this.cycle) {
      this.ensureStarted(trigger);
    }
    if (this.cycle && !this.cycle.started) {
      this.ensureStarted(trigger);
    }
    if (usage && this.cycle) {
      this.cycle.usage = usage;
      this.emitEvent({
        type: "contextUsageUpdated",
        turnId: this.turnId,
        usage,
      });
    }
    if (!this.isManualCompactionTurn) {
      this.settleAutoSuccessOnce();
    }
    return true;
  }

  // Resets a completed auto-compaction cycle so a second compaction later in the same turn emits cleanly.
  private startFreshAutoCycleIfSettled(): void {
    if (!this.isManualCompactionTurn && this.cycle?.settled) {
      this.cycle = null;
    }
  }

  // Ensures `compactionStarted` has been emitted once for the active compaction cycle.
  private ensureStarted(trigger: CompactionTrigger): void {
    if (!this.turnId) return;
    if (!this.cycle) {
      this.cycle = {
        started: false,
        settled: false,
        failed: false,
        trigger,
        usage: null,
        summaryChunks: [],
        summaryChars: 0,
      };
    }
    if (this.cycle.started) return;
    this.cycle.started = true;
    this.cycle.trigger = trigger;
    this.emitEvent({
      type: "compactionStarted",
      turnId: this.turnId,
      trigger,
    });
  }

  // Emits `compactionCompleted` at most once for an auto-compaction cycle.
  private settleAutoSuccessOnce(): void {
    if (!this.turnId || !this.cycle || this.cycle.settled) return;
    this.ensureStarted("auto");
    this.cycle.settled = true;
    this.emitEvent({
      type: "compactionCompleted",
      turnId: this.turnId,
      summary: null,
      usage: this.cycle.usage,
    });
  }

  // Emits `compactionFailed` at most once for the current compaction cycle.
  private emitFailureOnce(message: string): void {
    if (!this.turnId) return;
    if (!this.cycle) {
      this.ensureStarted(this.isManualCompactionTurn ? "manual" : "auto");
    }
    if (!this.cycle || this.cycle.settled) return;
    this.cycle.settled = true;
    this.cycle.failed = true;
    this.emitEvent({
      type: "compactionFailed",
      turnId: this.turnId,
      message,
    });
  }

  // Joins and trims buffered summary text for a manual compaction turn.
  private collectSummary(): string | null {
    if (!this.cycle || this.cycle.summaryChunks.length === 0) return null;
    const joined = this.cycle.summaryChunks.join("").trim();
    return joined.length > 0 ? joined : null;
  }
}
