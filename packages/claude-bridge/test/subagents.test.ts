// Verifies Claude bridge native subagent translation: task_started/progress/notification,
// nested parent_tool_use_id trace isolation, interaction origin attribution, and stopTask cancellation.
import { describe, expect, spyOn, test } from "bun:test";
import * as claudeSdk from "@anthropic-ai/claude-agent-sdk";
import { type BridgeEvent, bindSession, emit, runtime, session } from "@/state";
import { ClaudeSubagentTracker } from "@/subagents";
import {
  MAX_SUBAGENT_ALIASES,
  MAX_SUBAGENT_INTERACTION_ORIGINS,
  MAX_SUBAGENT_PENDING_HYDRATIONS,
  MAX_SUBAGENT_PER_AGENT_BLOCKS,
  MAX_TRACKED_SUBAGENTS,
} from "@/subagents/bounds";
import {
  appendBoundedBlockTrack,
  createTurn,
  diffBoundedBlockTrack,
  MAX_BLOCK_PREFIX_CHARS,
  MAX_REASONING_BUFFER_CHARS,
  MAX_TURN_TRACKED_ENTRIES,
} from "@/turn/turns";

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

  test("caps tracked subagents and tool hints at 128 and evicts LRU entries on overflow", async () => {
    const tracker = new ClaudeSubagentTracker();
    const turn = createTurn("turn-lru");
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
      const events = await captureEmitted(async () => {
        for (let i = 0; i < MAX_TRACKED_SUBAGENTS; i += 1) {
          tracker.registerAgentToolCall(turn, `hint-${i}`, "Agent", {
            subagent_type: `role-${i}`,
          });
        }
        // At exact cap (128), oldest hint is still retained.
        tracker.consumeTaskSystemMessage(turn, {
          type: "system",
          subtype: "task_started",
          task_id: "task-0",
          tool_use_id: "hint-0",
          description: "Zero",
          uuid: "u-0",
          session_id: "sess-1",
        });
        for (let i = 1; i < MAX_TRACKED_SUBAGENTS; i += 1) {
          tracker.consumeTaskSystemMessage(turn, {
            type: "system",
            subtype: "task_started",
            task_id: `task-${i}`,
            tool_use_id: `hint-${i}`,
            description: `Item ${i}`,
            uuid: `u-${i}`,
            session_id: "sess-1",
          });
        }
        // Refreshing `hint-0` promotes `task-0`; adding item 128 evicts `task-1` (LRU) and `hint-1`.
        await tracker.cancelSubagent("hint-0");
        tracker.registerAgentToolCall(
          turn,
          `hint-${MAX_TRACKED_SUBAGENTS}`,
          "Agent",
          { subagent_type: `role-${MAX_TRACKED_SUBAGENTS}` },
        );
        tracker.consumeTaskSystemMessage(turn, {
          type: "system",
          subtype: "task_started",
          task_id: `task-${MAX_TRACKED_SUBAGENTS}`,
          tool_use_id: `hint-${MAX_TRACKED_SUBAGENTS}`,
          description: "Overflow",
          uuid: "u-over",
          session_id: "sess-1",
        });
        await tracker.cancelSubagent("hint-1");
        await tracker.cancelSubagent(`hint-${MAX_TRACKED_SUBAGENTS}`);
        // Confirm oldest evicted hint is no longer applied on a fresh tracker at 129 hints.
        const hintTracker = new ClaudeSubagentTracker();
        const hintTurn = createTurn("turn-hint-lru");
        for (let i = 0; i <= MAX_TRACKED_SUBAGENTS; i += 1) {
          hintTracker.registerAgentToolCall(hintTurn, `h-${i}`, "Agent", {
            subagent_type: `role-${i}`,
          });
        }
        hintTracker.consumeTaskSystemMessage(hintTurn, {
          type: "system",
          subtype: "task_started",
          task_id: "task-evicted-hint",
          tool_use_id: "h-0",
          description: "Evicted hint",
          uuid: "u-evict-0",
          session_id: "sess-1",
        });
        hintTracker.consumeTaskSystemMessage(hintTurn, {
          type: "system",
          subtype: "task_started",
          task_id: "task-retained-hint",
          tool_use_id: "h-1",
          description: "Retained hint",
          uuid: "u-evict-1",
          session_id: "sess-1",
        });
      });

      const zeroLifecycle = events.find(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "task-0",
      );
      expect(
        zeroLifecycle?.type === "subagentLifecycle" &&
          zeroLifecycle.update.role,
      ).toBe("role-0");

      const evictedHintLifecycle = events.find(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "task-evicted-hint",
      );
      expect(
        evictedHintLifecycle?.type === "subagentLifecycle" &&
          evictedHintLifecycle.update.name,
      ).toBe("Subagent");

      const retainedHintLifecycle = events.find(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "task-retained-hint",
      );
      expect(
        retainedHintLifecycle?.type === "subagentLifecycle" &&
          retainedHintLifecycle.update.role,
      ).toBe("role-1");

      expect(stopped).toEqual([
        "task-0",
        "hint-1",
        `task-${MAX_TRACKED_SUBAGENTS}`,
      ]);
    } finally {
      runtime.current = prevCurrent;
    }
  });

  test("caps nested subagent reasoning deduplication prefix at 32 KiB", async () => {
    const tracker = new ClaudeSubagentTracker();
    const turn = createTurn("turn-reasoning-cap");
    const first = "r".repeat(MAX_REASONING_BUFFER_CHARS + 500);
    const makeAssistant = (thinking: string) =>
      ({
        type: "assistant",
        parent_tool_use_id: "tool-agent-cap",
        session_id: "sess-1",
        uuid: "u-cap",
        message: {
          id: "msg-cap",
          content: [{ type: "thinking", thinking }],
        },
      }) as never;

    const events = await captureEmitted(() => {
      tracker.consumeNestedAssistantMessage(turn, makeAssistant(first));
      tracker.consumeNestedAssistantMessage(
        turn,
        makeAssistant(`${first}tail`),
      );
      // Diverging inside the retained 32 KiB prefix suppresses duplicate emission.
      tracker.consumeNestedAssistantMessage(
        turn,
        makeAssistant(
          `${first.slice(0, MAX_REASONING_BUFFER_CHARS - 1)}X${first.slice(MAX_REASONING_BUFFER_CHARS)}ignored`,
        ),
      );
      // Diverging at byte 32 KiB (beyond 32 KiB cap, below 64 KiB) still emits the unseen suffix.
      tracker.consumeNestedAssistantMessage(
        turn,
        makeAssistant(
          `${first.slice(0, MAX_REASONING_BUFFER_CHARS)}Y${first.slice(MAX_REASONING_BUFFER_CHARS + 1)}tail+after-32k`,
        ),
      );
    });

    const reasoningDeltas = events
      .filter(
        (ev) =>
          ev.type === "subagentItemDelta" &&
          ev.delta.kind === "reasoning" &&
          typeof ev.delta.textDelta === "string",
      )
      .map((ev) =>
        ev.type === "subagentItemDelta" ? ev.delta.textDelta : undefined,
      );
    expect(reasoningDeltas).toEqual([first, "tail", "+after-32k"]);
  });

  test("bounds turn tracking caches, aliases, interaction origins, per-agent blocks, and pending hydrations", async () => {
    const turn = createTurn("turn-bounds");
    for (let i = 0; i <= MAX_TURN_TRACKED_ENTRIES; i += 1) {
      turn.blocks.set(`b-${i}`, { prefix: "p", emittedChars: 1 });
      turn.reasoningBlocks.set(`r-${i}`, { prefix: "r", emittedChars: 1 });
      turn.completedReasoning.set(`r-${i}`, true);
      turn.streamBlocks.set(i, { kind: "thinking", itemId: `s-${i}` });
      turn.toolCalls.set(`t-${i}`, {
        callId: `t-${i}`,
        toolName: "Read",
        inputText: null,
        summaryTitle: null,
        planApplied: false,
        completed: false,
      });
    }
    expect(turn.blocks.size).toBe(MAX_TURN_TRACKED_ENTRIES);
    expect(turn.blocks.has("b-0")).toBe(false);
    expect(turn.reasoningBlocks.size).toBe(MAX_TURN_TRACKED_ENTRIES);
    expect(turn.completedReasoning.size).toBe(MAX_TURN_TRACKED_ENTRIES);
    expect(turn.streamBlocks.size).toBe(MAX_TURN_TRACKED_ENTRIES);
    expect(turn.toolCalls.size).toBe(MAX_TURN_TRACKED_ENTRIES);

    const stopped: string[] = [];
    const prevCurrent = runtime.current;
    const prevSession = session();
    runtime.current = {
      handle: {
        stopTask: async (taskId: string) => {
          stopped.push(taskId);
        },
      },
    } as never;
    try {
      const aliasTracker = new ClaudeSubagentTracker();
      const aliasTurn = createTurn("turn-aliases");
      await captureEmitted(async () => {
        aliasTracker.consumeTaskSystemMessage(aliasTurn, {
          type: "system",
          subtype: "task_started",
          task_id: "task-alias-host",
          tool_use_id: "a-0",
          description: "Alias host",
          uuid: "u-alias-0",
          session_id: "sess-1",
        });
        // `task-alias-host` + `a-0`..`a-254` fills exact 256 alias slots; `a-255` overflows and evicts oldest.
        for (let i = 1; i < MAX_SUBAGENT_ALIASES; i += 1) {
          aliasTracker.consumeTaskSystemMessage(aliasTurn, {
            type: "system",
            subtype: "task_progress",
            task_id: "task-alias-host",
            tool_use_id: `a-${i}`,
            description: "Alias fill",
            uuid: `u-alias-${i}`,
            session_id: "sess-1",
          });
        }
        await aliasTracker.cancelSubagent("a-0");
        await aliasTracker.cancelSubagent("a-1");
      });
      expect(stopped).toEqual(["a-0", "task-alias-host"]);

      const originTracker = new ClaudeSubagentTracker();
      const originTurn = createTurn("turn-origins");
      await captureEmitted(() => {
        for (let i = 0; i <= MAX_SUBAGENT_INTERACTION_ORIGINS; i += 1) {
          originTracker.beginInteraction(originTurn, `req-${i}`, "ag-host");
        }
      });
      const evictedOriginEvents = await captureEmitted(() => {
        originTracker.endInteraction(originTurn, "req-0");
      });
      expect(
        evictedOriginEvents.some(
          (ev) =>
            ev.type === "subagentLifecycle" && ev.update.status === "running",
        ),
      ).toBe(false);
      const retainedOriginEvents = await captureEmitted(() => {
        originTracker.endInteraction(originTurn, "req-1");
      });
      expect(
        retainedOriginEvents.some(
          (ev) =>
            ev.type === "subagentLifecycle" &&
            ev.update.nativeSubagentId === "ag-host" &&
            ev.update.status === "running",
        ),
      ).toBe(true);

      const blockTracker = new ClaudeSubagentTracker();
      const blockTurn = createTurn("turn-blocks");
      const blockEvents = await captureEmitted(() => {
        const content = Array.from(
          { length: MAX_SUBAGENT_PER_AGENT_BLOCKS + 1 },
          () => ({ type: "text", text: "init" }),
        );
        blockTracker.consumeNestedAssistantMessage(blockTurn, {
          type: "assistant",
          parent_tool_use_id: "tool-agent-blocks",
          session_id: "sess-1",
          uuid: "u-blocks-1",
          message: { id: "msg-blocks", content },
        } as never);
        blockTracker.consumeNestedAssistantMessage(blockTurn, {
          type: "assistant",
          parent_tool_use_id: "tool-agent-blocks",
          session_id: "sess-1",
          uuid: "u-blocks-2",
          message: {
            id: "msg-blocks",
            content: [
              { type: "text", text: "evicted-replayed" },
              { type: "ignored" },
              { type: "text", text: "retained-same-len" },
            ],
          },
        } as never);
      });
      const replayed = blockEvents.filter(
        (ev) =>
          ev.type === "subagentItemDelta" &&
          ev.delta.kind === "assistant_text" &&
          ev.delta.textDelta === "evicted-replayed",
      );
      expect(replayed).toHaveLength(1);
      expect(
        blockEvents.some(
          (ev) =>
            ev.type === "subagentItemDelta" &&
            ev.delta.kind === "assistant_text" &&
            ev.delta.textDelta === "retained-same-len",
        ),
      ).toBe(false);

      const hydratedCalls: string[] = [];
      bindSession("sess-hyd-cap");
      const hydrationSpy = spyOn(
        claudeSdk,
        "getSubagentMessages",
      ).mockImplementation(async (_sessionId, agentId) => {
        hydratedCalls.push(agentId);
        return [];
      });
      try {
        const hydTracker = new ClaudeSubagentTracker();
        const hydTurn = createTurn("turn-hyd");
        await captureEmitted(async () => {
          for (let i = 0; i <= MAX_SUBAGENT_PENDING_HYDRATIONS; i += 1) {
            hydTracker.consumeTaskSystemMessage(hydTurn, {
              type: "system",
              subtype: "task_notification",
              task_id: `hyd-${i}`,
              tool_use_id: `hyd-tool-${i}`,
              status: "completed",
              output_file: "",
              summary: "done",
              uuid: `u-hyd-${i}`,
              session_id: "sess-hyd-cap",
            });
          }
          await hydTracker.settlePendingHydrations(200);
        });
        expect(hydratedCalls.length).toBe(MAX_SUBAGENT_PENDING_HYDRATIONS);
      } finally {
        hydrationSpy.mockRestore();
        bindSession(prevSession ?? "");
      }
    } finally {
      runtime.current = prevCurrent;
    }
  });
});
