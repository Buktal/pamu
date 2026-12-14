import { describe, expect, test } from "bun:test";
import type { ProviderEvent } from "@pamu/contracts";
import { buildProviderFailure } from "../src/classify";
import {
  handleAssistantMessage,
  handleStreamEvent,
  inspectCommandResult,
} from "../src/structured";
import {
  type ClaudeModelUsageSnapshot,
  createTurn,
  extractClaudeQuotaWindows,
  extractClaudeRateLimitTiming,
  extractClaudeTurnUsage,
} from "../src/turns";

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

    const failure = buildProviderFailure({
      code: "rate_limit_exceeded",
      summary: "HTTP 429 rate limit exceeded. Try again in 2m 15s.",
      resetAtMs: timing?.resetAtMs,
    });
    expect(failure.category).toBe("rate_limit");
    expect(failure.resetAtMs).toBe(1_760_000_500_000);
    expect(failure.retryAfterMs).toBe(135_000);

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

  test("deduplicates >32 KiB streamed reasoning blocks on final assistant message and gates stdout exit code parsing on isError", () => {
    const turn = createTurn("turn-reasoning");
    const longReasoning = "R".repeat(36_000);
    const tailSuffix = "END";
    const fullReasoning = `${longReasoning}${tailSuffix}`;

    const emitted: ProviderEvent[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      const text =
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) emitted.push(JSON.parse(trimmed) as ProviderEvent);
      }
      return true;
    }) as typeof process.stdout.write;

    try {
      handleStreamEvent(turn, {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: { id: "msg-r1" },
        },
      } as never);
      handleStreamEvent(turn, {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      } as never);
      handleStreamEvent(turn, {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: longReasoning },
        },
      } as never);
      handleAssistantMessage(turn, {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg-r1",
          content: [{ type: "thinking", thinking: fullReasoning }],
        },
      } as never);
    } finally {
      process.stdout.write = originalWrite;
    }

    const deltas = emitted.filter(
      (ev): ev is Extract<ProviderEvent, { type: "reasoningDelta" }> =>
        ev.type === "reasoningDelta",
    );
    expect(deltas.map((d) => d.text)).toEqual([longReasoning, tailSuffix]);

    const okResult = inspectCommandResult(
      "log line: Process finished with exit code 1",
      { stdout: "log line: Process finished with exit code 1" },
      false,
    );
    expect(okResult.exitCode).toBe(0);

    const errResult = inspectCommandResult(
      "Process finished with exit code 2",
      null,
      true,
    );
    expect(errResult.exitCode).toBe(2);
  });

  test("matches standalone HTTP 401/403/429 tokens without false-matching port numbers or line digits", () => {
    const authHttp = buildProviderFailure({ summary: "HTTP 401 Unauthorized" });
    expect(authHttp.category).toBe("auth");
    expect(authHttp.retryable).toBe(false);

    const rateLimitHttp = buildProviderFailure({ summary: "HTTP 429 error" });
    expect(rateLimitHttp.category).toBe("rate_limit");
    expect(rateLimitHttp.retryable).toBe(true);

    const lineNumberMsg = buildProviderFailure({
      summary: "Compiler failed at line 4012 on port 4290",
    });
    expect(lineNumberMsg.category).toBe("provider");

    const forbiddenLineMsg = buildProviderFailure({
      summary: "Mismatch near item_403_tag",
    });
    expect(forbiddenLineMsg.category).toBe("provider");
  });
});
