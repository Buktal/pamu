import { describe, expect, test } from "bun:test";
import { createBridgeSessionState } from "@/session/context";
import {
  collectUsageFromQuery,
  parseClaudeUsageControlResponse,
} from "@/standalone/usage";
import type { BridgeEvent } from "@/state";
import { parseClaudeMessageUsage } from "@/turn/compaction";
import {
  handleAssistantMessage,
  handleStreamEvent,
  handleUserMessage,
  type StructuredMessageContext,
} from "@/turn/structured";
import {
  type ClaudeModelUsageSnapshot,
  createTurn,
  extractClaudeQuotaWindows,
  extractClaudeRateLimitTiming,
  extractClaudeTurnUsage,
} from "@/turn/turns";

// Builds an isolated structured-message context capturing emitted events in memory.
function createTestStructuredContext(
  events: BridgeEvent[],
): StructuredMessageContext {
  return createBridgeSessionState({
    executable: "/usr/local/bin/claude",
    emit: (ev) => events.push(ev),
  });
}

describe("Claude bridge usage normalization & rate-limit extraction", () => {
  test("diffs cumulative modelUsage across turns without double counting and ignores unpriced zero cost", () => {
    const snapshots = new Map<string, ClaudeModelUsageSnapshot>();

    const turn1 = extractClaudeTurnUsage({
      modelUsage: {
        "claude-sonnet-4-20250514": {
          inputTokens: 1200,
          outputTokens: 400,
          cacheReadInputTokens: 3000,
          cacheCreation: {
            ephemeral_5m_input_tokens: 500,
            ephemeral_1h_input_tokens: 200,
          },
          thinkingTokens: 150,
          costUSD: 0.042,
        },
      },
      fallbackUsage: null,
      durationMs: 2100,
      previousSnapshots: snapshots,
    });

    expect(turn1).toEqual({
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 3000,
      cacheWriteTokens: 700,
      reasoningTokens: 150,
      modelId: "claude-sonnet-4-20250514",
      providerReportedCostUsd: 0.042,
      durationMs: 2100,
    });

    // Second turn in the same streaming QueryRun: cumulative counters include turn 1.
    const turn2 = extractClaudeTurnUsage({
      modelUsage: {
        "claude-sonnet-4-20250514": {
          inputTokens: 1700,
          outputTokens: 650,
          cacheReadInputTokens: 5000,
          cacheCreationInputTokens: 700,
          thinkingTokens: 200,
          costUSD: 0.062,
        },
      },
      fallbackUsage: null,
      durationMs: 1100,
      previousSnapshots: snapshots,
    });

    expect(turn2).toEqual({
      inputTokens: 500,
      outputTokens: 250,
      cacheReadTokens: 2000,
      cacheWriteTokens: 0,
      reasoningTokens: 50,
      modelId: "claude-sonnet-4-20250514",
      providerReportedCostUsd: expect.closeTo(0.02, 9),
      durationMs: 1100,
    });

    // Unpriced model must report null cost (never 0).
    const unpriced = extractClaudeTurnUsage({
      modelUsage: {
        "custom-local-claude": {
          inputTokens: 300,
          outputTokens: 100,
          costUSD: 0,
          costBasis: "unpriced",
        },
      },
      fallbackUsage: null,
      durationMs: 400,
      previousSnapshots: new Map(),
    });
    expect(unpriced?.providerReportedCostUsd).toBeNull();
  });

  test("extracts resetsAt and retryAfterMs from SDKRateLimitEvent and 429 text", () => {
    const timing = extractClaudeRateLimitTiming({
      type: "rate_limit_event",
      rate_limit_info: {
        resetsAt: 1_760_000_500,
        retryAfterMs: 45_000,
      },
    });
    expect(timing).toEqual({
      resetAtMs: 1_760_000_500_000,
      retryAfterMs: 45_000,
    });

    const windows = extractClaudeQuotaWindows({
      type: "rate_limit_event",
      rate_limit_info: {
        rateLimitType: "five_hour",
        utilization: 0.68,
        resetsAt: 1_760_000_500,
      },
    });
    expect(windows).toEqual([
      {
        windowId: "five_hour",
        label: "5h",
        usedPercent: 68,
        resetAtMs: 1_760_000_500_000,
      },
    ]);
  });

  test("deduplicates >32 KiB streamed reasoning blocks and forwards raw tool payloads for Rust classification", () => {
    const turn = createTurn("turn-reasoning");
    const longReasoning = "R".repeat(36_000);
    const tailSuffix = "END";
    const fullReasoning = `${longReasoning}${tailSuffix}`;

    const emitted: BridgeEvent[] = [];
    const ctx = createTestStructuredContext(emitted);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: { id: "msg-r1" },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: longReasoning },
      },
    } as never);
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        id: "msg-r1",
        content: [
          { type: "thinking", thinking: fullReasoning },
          {
            type: "tool_use",
            id: "call-bash-1",
            name: "Bash",
            input: { command: "echo hi" },
          },
        ],
      },
    } as never);
    handleUserMessage(ctx, turn, {
      type: "user",
      parent_tool_use_id: null,
      tool_use_result: { stdout: "hi\n" },
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call-bash-1",
            content: "hi\n",
            is_error: false,
          },
        ],
      },
    } as never);

    const deltas = emitted.filter(
      (ev): ev is Extract<BridgeEvent, { type: "reasoningDelta" }> =>
        ev.type === "reasoningDelta",
    );
    expect(deltas.map((d) => d.text)).toEqual([longReasoning, tailSuffix]);

    const started = emitted.find(
      (ev): ev is Extract<BridgeEvent, { type: "toolCallStarted" }> =>
        ev.type === "toolCallStarted" && ev.callId === "call-bash-1",
    );
    expect(started?.rawToolName).toBe("Bash");
    expect(started?.rawInput).toEqual({ command: "echo hi" });

    const completed = emitted.find(
      (ev): ev is Extract<BridgeEvent, { type: "toolCallCompleted" }> =>
        ev.type === "toolCallCompleted" && ev.callId === "call-bash-1",
    );
    expect(completed?.rawToolName).toBe("Bash");
    expect(completed?.isError).toBe(false);
    expect(completed?.resultText).toBe("hi\n");
    expect(completed?.toolUseResult).toEqual({ stdout: "hi\n" });
  });

  test("matches streamed text and thinking by per-kind ordinal, deduplicates uuid replays, and tracks stream usage", () => {
    const turn = createTurn("turn-dedup");
    const emitted: BridgeEvent[] = [];
    const ctx = createTestStructuredContext(emitted);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: {
          id: "msg-d1",
          usage: {
            input_tokens: 4_000,
            cache_read_input_tokens: 12_000,
            output_tokens: 1,
          },
        },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Step 1" },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Hello " },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_delta",
        usage: { input_tokens: 0, output_tokens: 42 },
      },
    } as never);
    // Authoritative SDK snapshots arrive one content block per message (local index is always 0).
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-think",
      parent_tool_use_id: null,
      message: {
        id: "msg-d1",
        model: "glm-5.3-flash",
        usage: { input_tokens: 0, cache_read_input_tokens: 0 },
        content: [{ type: "thinking", thinking: "Step 1" }],
      },
    } as never);
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-text",
      parent_tool_use_id: null,
      message: {
        id: "msg-d1",
        model: "glm-5.3-flash",
        usage: { input_tokens: 0, cache_read_input_tokens: 0 },
        content: [{ type: "text", text: "Hello world" }],
      },
    } as never);
    // Exact duplicate uuid replay must be ignored.
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-text",
      parent_tool_use_id: null,
      message: {
        id: "msg-d1",
        model: "glm-5.3-flash",
        content: [{ type: "text", text: "Hello world plus ignored" }],
      },
    } as never);
    // Synthetic assistant message usage must be ignored.
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-synth",
      parent_tool_use_id: null,
      message: {
        id: "msg-synth",
        model: "<synthetic>",
        usage: { input_tokens: 999_999 },
        content: [],
      },
    } as never);

    const textDeltas = emitted
      .filter(
        (ev): ev is Extract<BridgeEvent, { type: "textDelta" }> =>
          ev.type === "textDelta",
      )
      .map((ev) => ev.text);
    expect(textDeltas).toEqual(["Hello ", "world"]);
    expect(turn.lastAssistantContextTokens).toBe(16_000);
    expect(turn.lastAssistantModel).toBe("glm-5.3-flash");
  });

  test("handles empty streamed blocks, cumulative multi-block assistant frames, synthetic models, and invalid usage payloads", () => {
    expect(
      parseClaudeMessageUsage({
        input_tokens: "123",
        cache_read_input_tokens: -5,
        output_tokens: Number.NaN,
      }),
    ).toBeUndefined();
    expect(
      parseClaudeMessageUsage({
        input_tokens: 100,
        cache_read_input_tokens: "bad",
        iterations: [{ type: "message", input_tokens: 250 }],
      }),
    ).toEqual({
      input_tokens: 100,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      output_tokens: null,
      iterations: [
        {
          type: "message",
          input_tokens: 250,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          output_tokens: null,
        },
      ],
    });

    const turn = createTurn("turn-edge-dedup");
    const emitted: BridgeEvent[] = [];
    const ctx = createTestStructuredContext(emitted);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: { id: "msg-empty", model: "claude-sonnet-4-6" },
      },
    } as never);
    // Empty streamed text block omitted from assistant snapshot must NOT advance ordinals.
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_stop",
        index: 0,
      },
    } as never);
    handleStreamEvent(ctx, turn, {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "Real answer" },
      },
    } as never);
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-real-1",
      parent_tool_use_id: null,
      message: {
        id: "msg-empty",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Real answer" }],
      },
    } as never);
    // Synthetic assistant message must not overwrite tracked lastAssistantModel.
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-synth-model",
      parent_tool_use_id: null,
      message: {
        id: "msg-synth-2",
        model: "<synthetic>",
        content: [],
      },
    } as never);
    // Cumulative multi-block assistant frames with distinct UUIDs under one messageId must not duplicate earlier blocks.
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-cum-1",
      parent_tool_use_id: null,
      message: {
        id: "msg-cum",
        model: "claude-opus-4-6",
        content: [
          { type: "text", text: "Part A" },
          { type: "text", text: "Part B" },
        ],
      },
    } as never);
    handleAssistantMessage(ctx, turn, {
      type: "assistant",
      uuid: "u-cum-2",
      parent_tool_use_id: null,
      message: {
        id: "msg-cum",
        model: "claude-opus-4-6",
        content: [
          { type: "text", text: "Part A" },
          { type: "text", text: "Part B!" },
        ],
      },
    } as never);

    const textDeltas = emitted
      .filter(
        (ev): ev is Extract<BridgeEvent, { type: "textDelta" }> =>
          ev.type === "textDelta",
      )
      .map((ev) => ev.text);
    expect(textDeltas).toEqual(["Real answer", "Part A", "Part B", "!"]);
    expect(turn.lastAssistantModel).toBe("claude-opus-4-6");
  });
});

describe("Claude standalone get_usage control request & capability fallback", () => {
  test("parses official get_usage response rate_limits on 0-100 scale and ignores extra_usage", () => {
    const windows = parseClaudeUsageControlResponse({
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: {
          utilization: 1,
          utilization_precise: 1.2,
          resets_at: "2030-01-01T05:00:00.000Z",
        },
        seven_day: {
          utilization: 68,
          resets_at: "2030-01-07T00:00:00.000Z",
        },
        seven_day_sonnet: {
          utilization: null,
          utilization_precise: 92.5,
          resets_at: "2030-01-07T00:00:00.000Z",
        },
        seven_day_oauth_apps: {
          utilization: 50,
          resets_at: "2030-01-07T00:00:00.000Z",
        },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 50,
          used_credits: 10,
          utilization: 20,
        },
      },
    });

    expect(windows).toEqual([
      {
        windowId: "five_hour",
        label: "5h",
        usedPercent: 1,
        resetAtMs: Date.parse("2030-01-01T05:00:00.000Z"),
      },
      {
        windowId: "seven_day",
        label: "7d",
        usedPercent: 68,
        resetAtMs: Date.parse("2030-01-07T00:00:00.000Z"),
      },
      {
        windowId: "seven_day_sonnet",
        label: "7d Sonnet",
        usedPercent: 92.5,
        resetAtMs: Date.parse("2030-01-07T00:00:00.000Z"),
      },
    ]);

    expect(
      parseClaudeUsageControlResponse({
        rate_limits_available: false,
        rate_limits: {
          five_hour: { utilization: 99, resets_at: "2030-01-01T05:00:00.000Z" },
        },
      }),
    ).toEqual([]);
  });

  test("probes experimental SDK method with skipBehaviors and degrades gracefully when missing or throwing", async () => {
    const receivedOpts: unknown[] = [];
    const okHandle = {
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(
        opts?: unknown,
      ) {
        receivedOpts.push(opts);
        return {
          rate_limits_available: true,
          rate_limits: {
            five_hour: {
              utilization: 44,
              resets_at: "2030-01-01T05:00:00.000Z",
            },
          },
        };
      },
    };
    const windows = await collectUsageFromQuery(okHandle);
    expect(receivedOpts).toEqual([{ skipBehaviors: true }]);
    expect(windows).toEqual([
      {
        windowId: "five_hour",
        label: "5h",
        usedPercent: 44,
        resetAtMs: Date.parse("2030-01-01T05:00:00.000Z"),
      },
    ]);

    // Missing experimental method (renamed/removed in future SDK) degrades cleanly to [].
    expect(await collectUsageFromQuery({})).toEqual([]);

    // Throwing experimental method (older CLI rejecting `get_usage`) degrades cleanly to [].
    const failingHandle = {
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
        throw new Error("Unsupported control request: get_usage");
      },
    };
    expect(await collectUsageFromQuery(failingHandle)).toEqual([]);
  });
});
