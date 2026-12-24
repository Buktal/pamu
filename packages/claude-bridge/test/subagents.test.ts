// Verifies Claude bridge native subagent translation: task_started/progress/notification,
// nested parent_tool_use_id trace isolation, interaction origin attribution, and stopTask cancellation.
import { describe, expect, test } from "bun:test";
import { type BridgeEvent, emit, runtime } from "@/state";
import { ClaudeSubagentTracker } from "@/subagents";
import {
  appendBoundedBlockTrack,
  createTurn,
  diffBoundedBlockTrack,
  MAX_BLOCK_PREFIX_CHARS,
} from "@/turns";

// Captures emitted JSON lines on process.stdout during a synchronous or async callback.
async function captureEmitted(
  fn: () => void | Promise<void>,
): Promise<BridgeEvent[]> {
  const originalWrite = process.stdout.write.bind(process.stdout);
  const events: BridgeEvent[] = [];
  process.stdout.write = ((chunk: string | Uint8Array) => {
    const text =
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      events.push(JSON.parse(trimmed) as BridgeEvent);
    }
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = originalWrite;
  }
  return events;
}

describe("ClaudeSubagentTracker", () => {
  test("maps task_started, nested parent_tool_use_id items, task_progress, interaction waiting, and task_notification", async () => {
    const tracker = new ClaudeSubagentTracker();
    const turn = createTurn("turn-1");
    const events = await captureEmitted(() => {
      tracker.registerAgentToolCall(turn, "tool-agent-1", "Agent", {
        subagent_type: "research",
        description: "Audit runtime hooks",
        prompt: "Inspect core/runtime hooks",
      });
      tracker.consumeTaskSystemMessage(turn, {
        type: "system",
        subtype: "task_started",
        task_id: "task-42",
        tool_use_id: "tool-agent-1",
        description: "Audit runtime hooks",
        subagent_type: "research",
        prompt: "Inspect core/runtime hooks",
        uuid: "u-1",
        session_id: "sess-1",
      });
      tracker.consumeNestedAssistantMessage(turn, {
        type: "assistant",
        parent_tool_use_id: "tool-agent-1",
        session_id: "sess-1",
        uuid: "u-2",
        message: {
          id: "msg-sub-1",
          content: [
            { type: "thinking", thinking: "Tracing hooks..." },
            {
              type: "tool_use",
              id: "sub-tool-1",
              name: "Read",
              input: { file_path: "hooks.rs" },
            },
            { type: "text", text: "Found 2 hooks." },
          ],
        },
      } as never);
      tracker.consumeNestedUserMessage(turn, {
        type: "user",
        parent_tool_use_id: "tool-agent-1",
        session_id: "sess-1",
        uuid: "u-3",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "sub-tool-1",
              content: "ok",
              is_error: false,
            },
          ],
        },
      } as never);
      const origin = tracker.beginInteraction(turn, "req-1", "task-42");
      expect(origin).toEqual({
        subagentId: "task-42",
        name: "research",
        role: "research",
      });
      tracker.endInteraction(turn, "req-1");
      tracker.consumeTaskSystemMessage(turn, {
        type: "system",
        subtype: "task_progress",
        task_id: "task-42",
        tool_use_id: "tool-agent-1",
        description: "Audit runtime hooks",
        summary: "Reading storage schema",
        usage: { total_tokens: 100, tool_uses: 1, duration_ms: 500 },
        uuid: "u-4",
        session_id: "sess-1",
      });
      tracker.consumeTaskSystemMessage(turn, {
        type: "system",
        subtype: "task_notification",
        task_id: "task-42",
        tool_use_id: "tool-agent-1",
        status: "completed",
        output_file: "",
        summary: "Completed hook audit",
        uuid: "u-5",
        session_id: "sess-1",
      });
    });

    const lifecycles = events.filter((ev) => ev.type === "subagentLifecycle");
    const deltas = events.filter((ev) => ev.type === "subagentItemDelta");
    expect(lifecycles.length).toBeGreaterThanOrEqual(4);
    expect(lifecycles[0]?.update.hasDetailedStream).toBe(false);
    expect(lifecycles.some((ev) => ev.update.status === "waiting")).toBe(true);
    expect(lifecycles.at(-1)?.update.status).toBe("completed");
    expect(lifecycles.at(-1)?.update.hasDetailedStream).toBe(true);
    expect(lifecycles.at(-1)?.update.nativeSubagentId).toBe("task-42");
    expect(
      deltas.some(
        (ev) =>
          ev.delta.kind === "reasoning" &&
          ev.delta.textDelta === "Tracing hooks...",
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (ev) =>
          ev.delta.kind === "tool_call" && ev.delta.status === "completed",
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (ev) =>
          ev.delta.kind === "assistant_text" &&
          ev.delta.textDelta === "Found 2 hooks.",
      ),
    ).toBe(true);
  });

  test("cancels subagent via SDK stopTask using task_id alias", async () => {
    const tracker = new ClaudeSubagentTracker();
    const turn = createTurn("turn-2");
    const stopped: string[] = [];
    const prevCurrent = runtime.current;
    runtime.current = {
      handle: {
        stopTask: async (taskId: string) => {
          stopped.push(taskId);
        },
      },
    } as never;
    try {
      await captureEmitted(async () => {
        tracker.consumeTaskSystemMessage(turn, {
          type: "system",
          subtype: "task_started",
          task_id: "task-cancel-9",
          tool_use_id: "tool-agent-9",
          description: "Long search",
          uuid: "u-9",
          session_id: "sess-1",
        });
        await tracker.cancelSubagent("tool-agent-9");
      });
      expect(stopped).toEqual(["task-cancel-9"]);
    } finally {
      runtime.current = prevCurrent;
      expect(typeof emit).toBe("function");
    }
  });

  test("bounds retained text/reasoning block prefix while still diffing suffixes past 64 KiB", () => {
    const first = "x".repeat(MAX_BLOCK_PREFIX_CHARS + 500);
    const track = appendBoundedBlockTrack(undefined, first);
    expect(track.prefix.length).toBe(MAX_BLOCK_PREFIX_CHARS);
    expect(track.emittedChars).toBe(first.length);

    expect(diffBoundedBlockTrack(track, `${first}tail-delta`)).toBe(
      "tail-delta",
    );
    expect(diffBoundedBlockTrack(track, first)).toBe("");
    expect(diffBoundedBlockTrack(track, "different-prefix")).toBe("");
  });
});
