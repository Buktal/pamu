/**
 * Contract fixture tests for Claude Code bridge compaction and context usage translation.
 * Covers manual `/compact` prompt formatting, out-of-order `compact_boundary` / `compact_result`
 * deduplication, auto-compaction mid-turn, compaction failure, and `ContextUsageUpdated` extraction.
 */
import { describe, expect, test } from "bun:test";
import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderEvent } from "@pamu/contracts";
import {
  buildClaudeCompactPrompt,
  ClaudeCompactionTracker,
  extractAssistantContextTokens,
  extractModelContextWindow,
  mergeClaudeStreamUsage,
} from "@/turn/compaction";

describe("Claude bridge compaction & context usage protocol", () => {
  test("formats native /compact command with and without custom instructions", () => {
    expect(buildClaudeCompactPrompt(null)).toBe("/compact");
    expect(buildClaudeCompactPrompt("   ")).toBe("/compact");
    expect(buildClaudeCompactPrompt("  keep API contracts  ")).toBe(
      "/compact keep API contracts",
    );
  });

  test("manual /compact emits single deduplicated compactionCompleted with post_tokens and summary", () => {
    const events: ProviderEvent[] = [];
    const tracker = new ClaudeCompactionTracker((event) => events.push(event));
    tracker.recordContextWindow(200_000);
    tracker.beginTurn("turn-c1", true);

    expect(
      tracker.consumeSystemMessage({
        type: "system",
        subtype: "status",
        status: "compacting",
        uuid: "u-1",
        session_id: "sess-1",
      }),
    ).toBe(true);

    expect(
      tracker.consumeSystemMessage({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          trigger: "manual",
          pre_tokens: 95_000,
          post_tokens: 18_500,
          duration_ms: 4200,
        },
        uuid: "u-2",
        session_id: "sess-1",
      }),
    ).toBe(true);

    expect(
      tracker.consumeSystemMessage({
        type: "system",
        subtype: "status",
        status: null,
        compact_result: "success",
        uuid: "u-3",
        session_id: "sess-1",
      }),
    ).toBe(true);

    tracker.appendManualSummary("Compacted history down to API decisions.");
    tracker.finishManualTurnSuccess(null);

    expect(events).toEqual([
      {
        type: "compactionStarted",
        turnId: "turn-c1",
        trigger: "manual",
      },
      {
        type: "contextUsageUpdated",
        turnId: "turn-c1",
        usage: { usedTokens: 18_500, maxTokens: 200_000 },
      },
      {
        type: "compactionCompleted",
        turnId: "turn-c1",
        summary: "Compacted history down to API decisions.",
        usage: { usedTokens: 18_500, maxTokens: 200_000 },
      },
    ]);
  });

  test("deduplicates out-of-order compact_result before compact_boundary during auto-compaction", () => {
    const events: ProviderEvent[] = [];
    const tracker = new ClaudeCompactionTracker((event) => events.push(event));
    tracker.recordContextWindow(200_000);
    tracker.beginTurn("turn-n1", false);

    tracker.consumeSystemMessage({
      type: "system",
      subtype: "status",
      status: "compacting",
      uuid: "u-1",
      session_id: "sess-1",
    });
    // Out-of-order: compact_result arrives before compact_boundary.
    tracker.consumeSystemMessage({
      type: "system",
      subtype: "status",
      status: null,
      compact_result: "success",
      uuid: "u-2",
      session_id: "sess-1",
    });
    tracker.consumeSystemMessage({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: {
        trigger: "auto",
        pre_tokens: 160_000,
        post_tokens: 24_000,
      },
      uuid: "u-3",
      session_id: "sess-1",
    });

    const completedEvents = events.filter(
      (event) => event.type === "compactionCompleted",
    );
    expect(completedEvents).toHaveLength(1);
    expect(events).toEqual([
      { type: "compactionStarted", turnId: "turn-n1", trigger: "auto" },
      {
        type: "compactionCompleted",
        turnId: "turn-n1",
        summary: null,
        usage: null,
      },
      {
        type: "contextUsageUpdated",
        turnId: "turn-n1",
        usage: { usedTokens: 24_000, maxTokens: 200_000 },
      },
    ]);
  });

  test("handles compact_boundary without prior status:compacting and reports null usage when post_tokens absent", () => {
    const events: ProviderEvent[] = [];
    const tracker = new ClaudeCompactionTracker((event) => events.push(event));
    tracker.beginTurn("turn-n2", false);

    tracker.consumeSystemMessage({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: {
        trigger: "auto",
        pre_tokens: 110_000,
      },
      uuid: "u-1",
      session_id: "sess-1",
    });

    expect(events).toEqual([
      { type: "compactionStarted", turnId: "turn-n2", trigger: "auto" },
      {
        type: "compactionCompleted",
        turnId: "turn-n2",
        summary: null,
        usage: null,
      },
    ]);
  });

  test("emits compactionFailed once when status reports compact_result: failed", () => {
    const events: ProviderEvent[] = [];
    const tracker = new ClaudeCompactionTracker((event) => events.push(event));
    tracker.beginTurn("turn-c2", true);

    tracker.consumeSystemMessage({
      type: "system",
      subtype: "status",
      status: "compacting",
      uuid: "u-1",
      session_id: "sess-1",
    });
    tracker.consumeSystemMessage({
      type: "system",
      subtype: "status",
      status: null,
      compact_result: "failed",
      compact_error: "Conversation too short to compact",
      uuid: "u-2",
      session_id: "sess-1",
    });
    // Subsequent result error does not emit a duplicate compactionFailed.
    tracker.finishManualTurnFailure("Conversation too short to compact");

    expect(events).toEqual([
      { type: "compactionStarted", turnId: "turn-c2", trigger: "manual" },
      {
        type: "compactionFailed",
        turnId: "turn-c2",
        message: "Conversation too short to compact",
      },
    ]);
  });

  test("extracts context tokens from assistant usage and context window from modelUsage", () => {
    expect(
      extractAssistantContextTokens({
        input_tokens: 1_200,
        cache_creation_input_tokens: 3_000,
        cache_read_input_tokens: 45_800,
        output_tokens: 600,
      }),
    ).toBe(50_000);
    expect(
      extractAssistantContextTokens({
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      }),
    ).toBeNull();

    const modelUsage: Record<string, ModelUsage> = {
      "claude-sonnet-4-6": {
        inputTokens: 1200,
        outputTokens: 600,
        cacheReadInputTokens: 45800,
        cacheCreationInputTokens: 3000,
        webSearchRequests: 0,
        costUSD: 0.05,
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      },
    };
    expect(extractModelContextWindow(modelUsage)).toBe(200_000);
    expect(
      extractModelContextWindow(
        {
          "claude-sonnet-4-6": { contextWindow: 200_000 },
          "claude-opus-4-6[1m]": { contextWindow: 1_000_000 },
        },
        "claude-sonnet-4-6[1m]",
      ),
    ).toBe(200_000);
    expect(
      extractAssistantContextTokens({
        input_tokens: 90_000,
        cache_read_input_tokens: 500_000,
        iterations: [
          {
            type: "compaction",
            input_tokens: 80_000,
            cache_read_input_tokens: 400_000,
          },
          {
            type: "message",
            input_tokens: 2_000,
            cache_creation_input_tokens: 3_000,
            cache_read_input_tokens: 15_000,
          },
        ],
      }),
    ).toBe(20_000);
    expect(
      mergeClaudeStreamUsage(
        {
          input_tokens: 12_000,
          cache_read_input_tokens: 4_000,
          output_tokens: 1,
        },
        { input_tokens: 0, output_tokens: 320 },
      ),
    ).toEqual({
      input_tokens: 12_000,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: 4_000,
      output_tokens: 320,
      iterations: null,
    });
  });

  test("caps buffered manual compaction summary at 64 KiB", () => {
    const events: ProviderEvent[] = [];
    const tracker = new ClaudeCompactionTracker((event) => events.push(event));
    tracker.beginTurn("turn-c-cap", true);
    tracker.consumeSystemMessage({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: {
        trigger: "manual",
        pre_tokens: 1000,
        post_tokens: 200,
      },
      uuid: "u-cap",
      session_id: "sess-1",
    });

    const chunk = "a".repeat(30_000);
    tracker.appendManualSummary(chunk);
    tracker.appendManualSummary(chunk);
    tracker.appendManualSummary(chunk);
    tracker.finishManualTurnSuccess(null);

    const completed = events.find((ev) => ev.type === "compactionCompleted");
    expect(completed?.type).toBe("compactionCompleted");
    if (completed?.type === "compactionCompleted") {
      expect(completed.summary?.length).toBe(64 * 1024);
    }
  });
});
