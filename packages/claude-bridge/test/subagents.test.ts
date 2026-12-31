// Verifies Claude bridge native subagent translation: task_started/progress/notification,
// nested parent_tool_use_id trace isolation, interaction origin attribution, and stopTask cancellation.
import { describe, expect, test } from "bun:test";
import type { getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";
import { LRUCache } from "lru-cache";
import type { BridgeEvent } from "@/state";
import { ClaudeSubagentTracker } from "@/subagents";
import {
  MAX_SUBAGENT_ALIASES,
  MAX_SUBAGENT_HYDRATED_KEYS,
  MAX_SUBAGENT_INTERACTION_ORIGINS,
  MAX_SUBAGENT_PENDING_HYDRATIONS,
  MAX_SUBAGENT_PER_AGENT_BLOCKS,
  MAX_TRACKED_SUBAGENTS,
} from "@/subagents/bounds";
import { hydrateClaudeSubagentHistory } from "@/subagents/history";
import { ClaudeMessageBlockDeduper } from "@/turn/blockDeduper";
import {
  appendBoundedBlockTrack,
  createTurn,
  diffBoundedBlockTrack,
  MAX_BLOCK_PREFIX_CHARS,
  MAX_REASONING_BUFFER_CHARS,
  MAX_TURN_TRACKED_ENTRIES,
} from "@/turn/turns";

// Builds an isolated tracker wired to an in-memory event collector and optional SDK stubs.
function createTestTracker(opts?: {
  sessionId?: string;
  cwd?: string;
  onStopTask?: (taskId: string) => Promise<void>;
  getSubagentMessagesFn?: typeof getSubagentMessages;
}) {
  const events: BridgeEvent[] = [];
  const emit = (event: BridgeEvent) => events.push(event);
  const tracker = new ClaudeSubagentTracker({
    emit,
    markStarted: (turn) => {
      if (!turn.started) {
        turn.started = true;
        emit({ type: "turnStarted", turnId: turn.id });
      }
    },
    getSessionId: () => opts?.sessionId,
    getCwd: () => opts?.cwd ?? process.cwd(),
    getSubagentMessagesFn: opts?.getSubagentMessagesFn,
    getActiveHandle: opts?.onStopTask
      ? () => ({
          stopTask: opts.onStopTask as (taskId: string) => Promise<void>,
        })
      : undefined,
  });
  return { tracker, events, emit };
}

describe("ClaudeSubagentTracker", () => {
  test("maps task_started, nested parent_tool_use_id items, task_progress, interaction waiting, and task_notification", async () => {
    const { tracker, events } = createTestTracker();
    const turn = createTurn("turn-1");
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
    const stopped: string[] = [];
    const { tracker } = createTestTracker({
      onStopTask: async (taskId) => {
        stopped.push(taskId);
      },
    });
    const turn = createTurn("turn-2");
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
    expect(stopped).toEqual(["task-cancel-9"]);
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
    const stopped: string[] = [];
    const { tracker, events } = createTestTracker({
      onStopTask: async (taskId) => {
        stopped.push(taskId);
      },
    });
    const turn = createTurn("turn-lru");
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
    const { tracker: hintTracker, events: hintEvents } = createTestTracker();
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

    const zeroLifecycle = events.find(
      (ev) =>
        ev.type === "subagentLifecycle" &&
        ev.update.nativeSubagentId === "task-0",
    );
    expect(
      zeroLifecycle?.type === "subagentLifecycle" && zeroLifecycle.update.role,
    ).toBe("role-0");

    const evictedHintLifecycle = hintEvents.find(
      (ev) =>
        ev.type === "subagentLifecycle" &&
        ev.update.nativeSubagentId === "task-evicted-hint",
    );
    expect(
      evictedHintLifecycle?.type === "subagentLifecycle" &&
        evictedHintLifecycle.update.name,
    ).toBe("Subagent");

    const retainedHintLifecycle = hintEvents.find(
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
  });

  test("caps nested subagent reasoning deduplication prefix at 64 KiB", async () => {
    const { tracker, events } = createTestTracker();
    const turn = createTurn("turn-reasoning-cap");
    const first = "r".repeat(MAX_REASONING_BUFFER_CHARS + 500);
    const makeAssistant = (thinking: string, uuid: string) =>
      ({
        type: "assistant",
        parent_tool_use_id: "tool-agent-cap",
        session_id: "sess-1",
        uuid,
        message: {
          id: "msg-cap",
          content: [{ type: "thinking", thinking }],
        },
      }) as never;

    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "message_start",
        message: { id: "msg-cap" },
      },
    } as never);
    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      },
    } as never);
    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: first },
      },
    } as never);
    // Authoritative snapshot matching the streamed prefix emits only the unseen tail.
    tracker.consumeNestedAssistantMessage(
      turn,
      makeAssistant(`${first}tail`, "u-cap-1"),
    );
    // Diverging inside the retained 64 KiB prefix suppresses duplicate emission.
    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "message_start",
        message: { id: "msg-cap-div" },
      },
    } as never);
    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: first },
      },
    } as never);
    tracker.consumeNestedAssistantMessage(turn, {
      type: "assistant",
      parent_tool_use_id: "tool-agent-cap",
      session_id: "sess-1",
      uuid: "u-cap-div",
      message: {
        id: "msg-cap-div",
        content: [
          {
            type: "thinking",
            thinking: `${first.slice(0, MAX_REASONING_BUFFER_CHARS - 1)}X${first.slice(MAX_REASONING_BUFFER_CHARS)}ignored`,
          },
        ],
      },
    } as never);
    // Diverging at byte 64 KiB (beyond 64 KiB cap) still emits the unseen suffix.
    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "message_start",
        message: { id: "msg-cap-tail" },
      },
    } as never);
    tracker.consumeNestedStreamEvent(turn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-cap",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: first },
      },
    } as never);
    tracker.consumeNestedAssistantMessage(turn, {
      type: "assistant",
      parent_tool_use_id: "tool-agent-cap",
      session_id: "sess-1",
      uuid: "u-cap-tail",
      message: {
        id: "msg-cap-tail",
        content: [
          {
            type: "thinking",
            thinking: `${first.slice(0, MAX_REASONING_BUFFER_CHARS)}Y${first.slice(MAX_REASONING_BUFFER_CHARS + 1)}tail+after-32k`,
          },
        ],
      },
    } as never);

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
    expect(reasoningDeltas).toEqual([
      first,
      "tail",
      first,
      first,
      "tail+after-32k",
    ]);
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

    // Verify all 5 bounded LRUCaches inside ClaudeMessageBlockDeduper at exact cap and cap + 1.
    for (const maxEntries of [
      MAX_TURN_TRACKED_ENTRIES,
      MAX_SUBAGENT_PER_AGENT_BLOCKS,
    ]) {
      const deduper =
        maxEntries === MAX_TURN_TRACKED_ENTRIES
          ? turn.blockDeduper
          : new ClaudeMessageBlockDeduper(maxEntries);
      for (let i = 0; i < maxEntries; i += 1) {
        deduper.allocateStreamKey(`m-${i}`, "text");
        deduper.allocateStreamKey(`m-${i}`, "thinking");
        deduper.resolveSnapshotKey(`m-${i}`, "text", 0, 1);
        deduper.resolveSnapshotKey(`m-${i}`, "thinking", 0, 1);
        expect(deduper.isDuplicateAssistantUuid(`uuid-${i}`)).toBe(false);
      }
      expect(deduper.streamTextCounts.size).toBe(maxEntries);
      expect(deduper.streamThinkingCounts.size).toBe(maxEntries);
      expect(deduper.snapshotTextCounts.size).toBe(maxEntries);
      expect(deduper.snapshotThinkingCounts.size).toBe(maxEntries);
      expect(deduper.seenAssistantUuids.size).toBe(maxEntries);
      expect(deduper.seenAssistantUuids.has("uuid-0")).toBe(true);

      // Overflow by 1 evicts the least-recently-used entry (`0`) while keeping size capped at `maxEntries`.
      deduper.allocateStreamKey("m-overflow", "text");
      deduper.allocateStreamKey("m-overflow", "thinking");
      deduper.resolveSnapshotKey("m-overflow", "text", 0, 1);
      deduper.resolveSnapshotKey("m-overflow", "thinking", 0, 1);
      expect(deduper.isDuplicateAssistantUuid("uuid-overflow")).toBe(false);
      expect(deduper.streamTextCounts.size).toBe(maxEntries);
      expect(deduper.streamTextCounts.has("m-0")).toBe(false);
      expect(deduper.streamThinkingCounts.has("m-0")).toBe(false);
      expect(deduper.snapshotTextCounts.has("m-0")).toBe(false);
      expect(deduper.snapshotThinkingCounts.has("m-0")).toBe(false);
      expect(deduper.seenAssistantUuids.has("uuid-0")).toBe(false);
      expect(deduper.isDuplicateAssistantUuid("uuid-0")).toBe(false);
    }

    const stopped: string[] = [];
    const { tracker: aliasTracker } = createTestTracker({
      onStopTask: async (taskId) => {
        stopped.push(taskId);
      },
    });
    const aliasTurn = createTurn("turn-aliases");
    aliasTracker.consumeTaskSystemMessage(aliasTurn, {
      type: "system",
      subtype: "task_started",
      task_id: "task-alias-host",
      tool_use_id: "a-0",
      description: "Alias host",
      uuid: "u-alias-0",
      session_id: "sess-1",
    });
    // `a-0`..`a-255` fills all 256 non-self alias slots; `a-256` evicts `a-0` and `a-257` evicts `a-1`.
    for (let i = 1; i <= MAX_SUBAGENT_ALIASES + 1; i += 1) {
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
    // `a-0` still resolves via live `parentToolCallId` fallback scan; evicted `a-1` falls back raw; `a-2` remains aliased.
    await aliasTracker.cancelSubagent("a-0");
    await aliasTracker.cancelSubagent("a-1");
    await aliasTracker.cancelSubagent("a-2");
    expect(stopped).toEqual(["task-alias-host", "a-1", "task-alias-host"]);

    const { tracker: originTracker, events: originEvents } =
      createTestTracker();
    const originTurn = createTurn("turn-origins");
    for (let i = 0; i <= MAX_SUBAGENT_INTERACTION_ORIGINS; i += 1) {
      originTracker.beginInteraction(originTurn, `req-${i}`, "ag-host");
    }
    originEvents.length = 0;
    originTracker.endInteraction(originTurn, "req-0");
    expect(
      originEvents.some(
        (ev) =>
          ev.type === "subagentLifecycle" && ev.update.status === "running",
      ),
    ).toBe(false);
    originEvents.length = 0;
    originTracker.endInteraction(originTurn, "req-1");
    expect(
      originEvents.some(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "ag-host" &&
          ev.update.status === "running",
      ),
    ).toBe(true);

    const { tracker: blockTracker, events: blockEvents } = createTestTracker();
    const blockTurn = createTurn("turn-blocks");
    blockTracker.consumeNestedStreamEvent(blockTurn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-blocks",
      event: {
        type: "message_start",
        message: { id: "msg-blocks" },
      },
    } as never);
    for (let i = 0; i <= MAX_SUBAGENT_PER_AGENT_BLOCKS; i += 1) {
      blockTracker.consumeNestedStreamEvent(blockTurn, {
        type: "stream_event",
        parent_tool_use_id: "tool-agent-blocks",
        event: {
          type: "content_block_start",
          index: i,
          content_block: { type: "text", text: "init" },
        },
      } as never);
    }
    // Per-kind ordinal 0 was evicted by MAX_SUBAGENT_PER_AGENT_BLOCKS + 1 streamed text blocks.
    blockTracker.consumeNestedAssistantMessage(blockTurn, {
      type: "assistant",
      parent_tool_use_id: "tool-agent-blocks",
      session_id: "sess-1",
      uuid: "u-blocks-2",
      message: {
        id: "msg-blocks",
        content: [{ type: "text", text: "evicted-replayed" }],
      },
    } as never);
    // At exact capacity (MAX_SUBAGENT_PER_AGENT_BLOCKS blocks), ordinal 0 stays retained and suppresses a mismatch.
    blockTracker.consumeNestedStreamEvent(blockTurn, {
      type: "stream_event",
      parent_tool_use_id: "tool-agent-blocks-exact",
      event: {
        type: "message_start",
        message: { id: "msg-blocks-exact" },
      },
    } as never);
    for (let i = 0; i < MAX_SUBAGENT_PER_AGENT_BLOCKS; i += 1) {
      blockTracker.consumeNestedStreamEvent(blockTurn, {
        type: "stream_event",
        parent_tool_use_id: "tool-agent-blocks-exact",
        event: {
          type: "content_block_start",
          index: i,
          content_block: { type: "text", text: "init" },
        },
      } as never);
    }
    blockTracker.consumeNestedAssistantMessage(blockTurn, {
      type: "assistant",
      parent_tool_use_id: "tool-agent-blocks-exact",
      session_id: "sess-1",
      uuid: "u-blocks-exact",
      message: {
        id: "msg-blocks-exact",
        content: [{ type: "text", text: "retained-same-len" }],
      },
    } as never);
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
    const { tracker: hydTracker } = createTestTracker({
      sessionId: "sess-hyd-cap",
      getSubagentMessagesFn: async (_sessionId, agentId) => {
        hydratedCalls.push(agentId);
        return [];
      },
    });
    const hydTurn = createTurn("turn-hyd");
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
    expect(hydratedCalls.length).toBe(MAX_SUBAGENT_PENDING_HYDRATIONS);
  });

  test("ignores synthetic heartbeat and Agent/Task tool_progress frames", () => {
    const { tracker, events } = createTestTracker();
    const turn = createTurn("turn-heartbeat");
    tracker.registerAgentToolCall(turn, "call-agent-hb", "Agent", {
      subagent_type: "general-purpose",
      description: "Review SVG animation",
      prompt: "Review pelican-bicycle.html",
    });
    tracker.consumeNestedToolProgress(turn, {
      type: "tool_progress",
      parent_tool_use_id: "call-agent-hb",
      tool_use_id: "call-agent-hb-heartbeat-0",
      tool_name: "Agent",
      elapsed_time_seconds: 25,
      uuid: "u-hb-0",
      session_id: "sess-hb",
    } as never);
    tracker.consumeNestedToolProgress(turn, {
      type: "tool_progress",
      parent_tool_use_id: "call-agent-hb",
      tool_use_id: "call-agent-hb-heartbeat-1",
      tool_name: "Agent",
      elapsed_time_seconds: 50,
      uuid: "u-hb-1",
      session_id: "sess-hb",
    } as never);
    const toolDeltas = events.filter(
      (ev) => ev.type === "subagentItemDelta" && ev.delta.kind === "tool_call",
    );
    expect(toolDeltas).toHaveLength(0);
    const lifecycles = events.filter((ev) => ev.type === "subagentLifecycle");
    expect(
      lifecycles.some((ev) => ev.update.currentStepSummary === "Agent"),
    ).toBe(false);
  });

  test("hydrates thinking, tool_result, and assistant text even after Read tool_progress", async () => {
    const { tracker, events } = createTestTracker({
      sessionId: "sess-hyd-rich",
      getSubagentMessagesFn: async () =>
        [
          {
            type: "assistant",
            message: {
              content: [
                {
                  type: "thinking",
                  thinking: "Checking SVG coordinates carefully.",
                },
                {
                  type: "tool_use",
                  id: "read-1",
                  name: "Read",
                  input: { file_path: "/workspace/demo-animation.html" },
                },
                {
                  type: "text",
                  text: "Found 2 coordinate issues in the animation.",
                },
              ],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "read-1",
                  content: "<svg>...</svg>",
                  is_error: false,
                },
              ],
            },
          },
        ] as never,
    });
    const turn = createTurn("turn-hyd-rich");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "agent-rich-1",
      tool_use_id: "call-rich-1",
      description: "Review HTML",
      uuid: "u-rich-start",
      session_id: "sess-hyd-rich",
    });
    tracker.consumeNestedToolProgress(turn, {
      type: "tool_progress",
      parent_tool_use_id: "call-rich-1",
      tool_use_id: "read-1",
      tool_name: "Read",
      elapsed_time_seconds: 1,
      uuid: "u-rich-prog",
      session_id: "sess-hyd-rich",
    } as never);
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "agent-rich-1",
      tool_use_id: "call-rich-1",
      status: "completed",
      output_file: "",
      summary: "Done",
      uuid: "u-rich-end",
      session_id: "sess-hyd-rich",
    });
    await tracker.settlePendingHydrations(500);
    const deltas = events.filter((ev) => ev.type === "subagentItemDelta");
    expect(
      deltas.some(
        (ev) =>
          ev.delta.kind === "reasoning" &&
          ev.delta.textDelta === "Checking SVG coordinates carefully.",
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (ev) =>
          ev.delta.kind === "assistant_text" &&
          ev.delta.textDelta === "Found 2 coordinate issues in the animation.",
      ),
    ).toBe(true);
    expect(
      deltas.some(
        (ev) =>
          ev.delta.kind === "tool_call" &&
          ev.delta.status === "completed" &&
          ev.delta.title === "Read demo-animation.html" &&
          ev.delta.outputDelta === "<svg>...</svg>",
      ),
    ).toBe(true);
  });

  test("emits final-summary assistant_text fallback when hydrated history contains no text", async () => {
    const { tracker, events } = createTestTracker({
      sessionId: "sess-hyd-fallback",
      getSubagentMessagesFn: async () => [],
    });
    const turn = createTurn("turn-hyd-fallback");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "agent-fb-1",
      tool_use_id: "call-fb-1",
      description: "Review",
      uuid: "u-fb-start",
      session_id: "sess-hyd-fallback",
    });
    tracker.completeAgentToolCall(
      turn,
      "call-fb-1",
      false,
      "Complete review report body.",
    );
    await tracker.settlePendingHydrations(500);
    expect(
      events.some(
        (ev) =>
          ev.type === "subagentItemDelta" &&
          ev.delta.itemId === "final-summary" &&
          ev.delta.kind === "assistant_text" &&
          ev.delta.textDelta === "Complete review report body.",
      ),
    ).toBe(true);
  });

  test("caps subagent hydratedKeys deduplication LRU at MAX_SUBAGENT_HYDRATED_KEYS", async () => {
    const events: BridgeEvent[] = [];
    const hydratedKeys = new LRUCache<string, true>({
      max: MAX_SUBAGENT_HYDRATED_KEYS,
    });
    await hydrateClaudeSubagentHistory({
      emit: (ev) => events.push(ev),
      sessionId: "sess-hyd-lru",
      cwd: process.cwd(),
      getSubagentMessagesFn: async () =>
        [
          {
            type: "assistant",
            message: { content: [{ type: "text", text: "Hello" }] },
          },
        ] as never,
      turnId: "turn-hyd-lru",
      nativeSubagentId: "agent-lru-1",
      agentId: "agent-lru-1",
      isTurnStillActive: () => true,
      state: {
        hydratedKeys,
        knownToolIds: new Set(),
        emittedAssistantText: false,
      },
    });
    expect(hydratedKeys.has("hydrated-text:0:0")).toBe(true);
    for (let i = 0; i <= MAX_SUBAGENT_HYDRATED_KEYS; i += 1) {
      hydratedKeys.set(`k-${i}`, true);
    }
    expect(hydratedKeys.size).toBe(MAX_SUBAGENT_HYDRATED_KEYS);
    expect(hydratedKeys.has("k-0")).toBe(false);
    expect(hydratedKeys.has(`k-${MAX_SUBAGENT_HYDRATED_KEYS}`)).toBe(true);
  });

  test("skips history hydration after live nested stream events so blocks and tool outputs never duplicate", async () => {
    let hydrateCalls = 0;
    const { tracker, events } = createTestTracker({
      sessionId: "sess-hyd-skip-live",
      getSubagentMessagesFn: async () => {
        hydrateCalls += 1;
        return [
          {
            type: "assistant",
            message: {
              content: [
                { type: "thinking", thinking: "duplicate thinking" },
                {
                  type: "tool_use",
                  id: "live-tool-1",
                  name: "Read",
                  input: { file_path: "/ws/a.ts" },
                },
                { type: "text", text: "duplicate text" },
              ],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "live-tool-1",
                  content: "file body",
                  is_error: false,
                },
              ],
            },
          },
        ] as never;
      },
    });
    const turn = createTurn("turn-hyd-skip-live");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "agent-live-1",
      tool_use_id: "call-live-1",
      description: "Live stream",
      uuid: "u-live-start",
      session_id: "sess-hyd-skip-live",
    });
    tracker.consumeNestedAssistantMessage(turn, {
      type: "assistant",
      parent_tool_use_id: "call-live-1",
      session_id: "sess-hyd-skip-live",
      uuid: "u-live-a1",
      message: {
        id: "msg-live-1",
        content: [
          { type: "thinking", thinking: "live thinking" },
          {
            type: "tool_use",
            id: "live-tool-1",
            name: "Read",
            input: { file_path: "/ws/a.ts" },
          },
          { type: "text", text: "live text" },
        ],
      },
    } as never);
    tracker.consumeNestedUserMessage(turn, {
      type: "user",
      parent_tool_use_id: "call-live-1",
      session_id: "sess-hyd-skip-live",
      uuid: "u-live-u1",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "live-tool-1",
            content: "file body",
            is_error: false,
          },
        ],
      },
    } as never);
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "agent-live-1",
      tool_use_id: "call-live-1",
      status: "completed",
      output_file: "",
      summary: "Done",
      uuid: "u-live-end",
      session_id: "sess-hyd-skip-live",
    });
    await tracker.settlePendingHydrations(500);
    expect(hydrateCalls).toBe(0);
    const outputDeltas = events.filter(
      (ev) =>
        ev.type === "subagentItemDelta" &&
        ev.delta.kind === "tool_call" &&
        ev.delta.outputDelta === "file body",
    );
    expect(outputDeltas).toHaveLength(1);
  });

  test("keeps background subagent running across async_launched tool_result until task_notification", () => {
    const { tracker, events } = createTestTracker();
    const turn = createTurn("turn-bg-1");
    tracker.registerAgentToolCall(turn, "tool-bg-1", "Agent", {
      subagent_type: "Explore",
      description: "Scan backend routes",
      prompt: "Inspect routes",
      run_in_background: true,
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "bg-task-1",
      tool_use_id: "tool-bg-1",
      task_type: "local_agent",
      subagent_type: "Explore",
      is_backgrounded: true,
      description: "Scan backend routes",
      uuid: "u-bg-1",
      session_id: "sess-bg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // Parallel tool_result without tool_use_result must not prematurely complete a background subagent.
    tracker.completeAgentToolCall(
      turn,
      "tool-bg-1",
      false,
      "Async agent launched successfully.",
    );
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);
    const lifecyclesBeforeNotification = events.filter(
      (ev) => ev.type === "subagentLifecycle",
    );
    expect(lifecyclesBeforeNotification.at(-1)?.update.status).toBe("running");
    expect(lifecyclesBeforeNotification.at(-1)?.update.canCancel).toBe(true);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "bg-task-1",
      tool_use_id: "tool-bg-1",
      status: "completed",
      output_file: "",
      summary: "Found 5 routes",
      uuid: "u-bg-2",
      session_id: "sess-bg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
    const lifecyclesAfterNotification = events.filter(
      (ev) => ev.type === "subagentLifecycle",
    );
    expect(lifecyclesAfterNotification.at(-1)?.update.status).toBe("completed");
    expect(lifecyclesAfterNotification.at(-1)?.update.canCancel).toBe(false);
  });

  test("tracks background_tasks_changed level semantics and excludes local_bash and ambient tasks", () => {
    const { tracker } = createTestTracker();
    const turn = createTurn("turn-bg-level");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "bash-dev-server",
          task_type: "local_bash",
          description: "Run dev server",
        },
        {
          task_id: "ambient-watcher",
          task_type: "local_agent",
          description: "Ambient observer",
          ambient: true,
        },
      ],
      uuid: "u-lvl-1",
      session_id: "sess-lvl",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "agent-bg-9",
          task_type: "local_agent",
          subagent_type: "Explore",
          description: "Explore codebase",
        },
      ],
      uuid: "u-lvl-2",
      session_id: "sess-lvl",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // Dropping from background_tasks_changed clears stale background tracking even without task_notification.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "u-lvl-3",
      session_id: "sess-lvl",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
  });

  test("marks foreground subagent as backgrounded on task_updated patch.is_backgrounded", () => {
    const { tracker } = createTestTracker();
    const turn = createTurn("turn-bg-patch");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "fg-to-bg-1",
      tool_use_id: "tool-fg-1",
      task_type: "local_agent",
      is_backgrounded: false,
      description: "Foreground task",
      uuid: "u-fg-1",
      session_id: "sess-fg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "fg-to-bg-1",
      patch: { is_backgrounded: true },
      uuid: "u-fg-2",
      session_id: "sess-fg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "fg-to-bg-1",
      patch: { status: "completed" },
      uuid: "u-fg-3",
      session_id: "sess-fg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
  });

  test("emits terminal lifecycle on task_updated and preserves remote agents across background_tasks_changed", () => {
    const { tracker, events } = createTestTracker();
    const turn = createTurn("turn-bg-remote-reconcile");
    tracker.markAgentBackgrounded(
      turn,
      "tool-local-1",
      "local-task-1",
      "Local exploration",
      false,
    );
    tracker.markAgentBackgrounded(
      turn,
      "tool-remote-1",
      "remote-task-1",
      "Remote workflow",
      true,
    );
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // Empty background_tasks_changed with deferred result clears local background entries while keeping remote ones alive.
    tracker.consumeTaskSystemMessage(
      turn,
      {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
        uuid: "u-reconcile-empty",
        session_id: "sess-rem",
      },
      true,
    );
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "remote-task-1",
      patch: { status: "failed" },
      uuid: "u-remote-failed",
      session_id: "sess-rem",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
    const remoteLifecycles = events.flatMap((ev) =>
      ev.type === "subagentLifecycle" &&
      ev.update.nativeSubagentId === "remote-task-1"
        ? [ev.update]
        : [],
    );
    expect(remoteLifecycles.at(-1)?.status).toBe("failed");
    expect(remoteLifecycles.at(-1)?.canCancel).toBe(false);
  });

  test("propagates patch.error on terminal task_updated and preserves task-ID-less local background agents", () => {
    const { tracker, events } = createTestTracker();
    const turn = createTurn("turn-bg-taskidless");
    tracker.markAgentBackgrounded(
      turn,
      "tool-no-id",
      undefined,
      "Local async agent without agentId",
      false,
    );
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // An unrelated empty background_tasks_changed must not clear entries with no taskId.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "u-no-id-empty",
      session_id: "sess-no-id",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    tracker.markAgentBackgrounded(
      turn,
      "tool-err-id",
      "err-task-1",
      "Failing local agent",
      false,
    );
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "err-task-1",
      patch: { status: "failed", error: "boom details" },
      uuid: "u-err-failed",
      session_id: "sess-no-id",
    });
    const failedLifecycles = events.flatMap((ev) =>
      ev.type === "subagentLifecycle" &&
      ev.update.nativeSubagentId === "err-task-1"
        ? [ev.update]
        : [],
    );
    expect(failedLifecycles.at(-1)?.status).toBe("failed");
    expect(failedLifecycles.at(-1)?.error).toBe("boom details");
  });

  test("preserves isRemote when remote_agent promotes to background via task_updated", () => {
    const { tracker } = createTestTracker();
    const turn = createTurn("turn-remote-promote");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "remote-fg-1",
      tool_use_id: "tool-remote-fg-1",
      task_type: "remote_agent",
      is_backgrounded: false,
      description: "Remote task initially foreground",
      uuid: "u-rfg-1",
      session_id: "sess-rfg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "remote-fg-1",
      patch: { is_backgrounded: true },
      uuid: "u-rfg-2",
      session_id: "sess-rfg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // Local background reconciliation must not drop promoted remote_agent entries.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "u-rfg-3",
      session_id: "sess-rfg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "remote-fg-1",
      patch: { status: "completed" },
      uuid: "u-rfg-4",
      session_id: "sess-rfg",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
  });

  test("round6: out-of-order background_tasks_changed, remote_agent persistence, and local_bash hydration skip", async () => {
    let hydratedCalls = 0;
    const { tracker } = createTestTracker({
      sessionId: "sess-r6",
      getSubagentMessagesFn: async () => {
        hydratedCalls += 1;
        return [] as never;
      },
    });
    const turn = createTurn("turn-r6");

    // 1. Newly launched unseen local agent survives an out-of-order non-empty snapshot.
    tracker.markAgentBackgrounded(turn, "tool-new", "new-local", "New", false);
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "other-local",
          task_type: "local_agent",
          description: "Other",
          status: "running",
        },
      ],
      uuid: "u-r6-1",
      session_id: "sess-r6",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // 2. remote_agent stays remote across background_tasks_changed and survives an empty snapshot.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "remote-stay",
      tool_use_id: "tool-rem-stay",
      task_type: "remote_agent",
      is_backgrounded: true,
      description: "Remote",
      uuid: "u-r6-2",
      session_id: "sess-r6",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "remote-stay",
          task_type: "remote_agent",
          description: "Remote",
          status: "running",
        },
      ],
      uuid: "u-r6-3",
      session_id: "sess-r6",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "u-r6-4",
      session_id: "sess-r6",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // 3. Terminal task_updated for local_bash must not invoke subagent history hydration.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "bash-1",
      task_type: "local_bash",
      description: "Run ls",
      uuid: "u-r6-5",
      session_id: "sess-r6",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "bash-1",
      patch: { status: "completed" },
      uuid: "u-r6-6",
      session_id: "sess-r6",
    });
    await tracker.settlePendingHydrations(50);
    expect(hydratedCalls).toBe(0);
  });

  test("round7: null taskType hydrates on task_updated and mid-turn empty snapshot keeps unseen local subagent", async () => {
    let hydratedCalls = 0;
    const { tracker } = createTestTracker({
      sessionId: "sess-r7",
      getSubagentMessagesFn: async () => {
        hydratedCalls += 1;
        return [];
      },
    });
    const turn = createTurn("turn-r7");
    tracker.markAgentBackgrounded(
      turn,
      "tool-r7-1",
      "local-r7-1",
      undefined,
      false,
    );
    // Mid-turn empty snapshot (hasDeferredResult = false) must not drop unseen local subagent.
    tracker.consumeTaskSystemMessage(
      turn,
      {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
        uuid: "u-r7-empty",
        session_id: "sess-r7",
      },
      false,
    );
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);

    // Terminal task_updated with taskType === null triggers hydration and clears active background tracking.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "local-r7-1",
      patch: { status: "completed" },
      uuid: "u-r7-done",
      session_id: "sess-r7",
    });
    await tracker.settlePendingHydrations(50);
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
    expect(hydratedCalls).toBe(1);
  });

  test("round8: out-of-order task_started keeps terminal subagent settled and local_bash emits zero lifecycle events", () => {
    const { tracker, events } = createTestTracker({
      sessionId: "sess-r8",
    });
    const lifecycleCount = () =>
      events.filter((event) => event.type === "subagentLifecycle").length;
    const turn = createTurn("turn-r8");

    // 1. Out-of-order task_started after task_notification must not resurrect terminal subagent.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-ooo-1",
      tool_use_id: "tool-ooo-1",
      status: "completed",
      summary: "done early",
      output_file: "",
      uuid: "u-r8-1",
      session_id: "sess-r8",
    });
    const afterNotifyCount = lifecycleCount();
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-ooo-1",
      tool_use_id: "tool-ooo-1",
      task_type: "local_agent",
      is_backgrounded: true,
      description: "late started frame",
      uuid: "u-r8-2",
      session_id: "sess-r8",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
    expect(lifecycleCount()).toBe(afterNotifyCount);

    // 2. Non-subagent local_bash frames must emit zero subagentLifecycle events.
    const beforeBashCount = lifecycleCount();
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "bash-r8-1",
      task_type: "local_bash",
      description: "run checks",
      uuid: "u-r8-3",
      session_id: "sess-r8",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_progress",
      task_id: "bash-r8-1",
      description: "still running",
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: 1 },
      uuid: "u-r8-4",
      session_id: "sess-r8",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "bash-r8-1",
      patch: { status: "completed" },
      uuid: "u-r8-5",
      session_id: "sess-r8",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "bash-r8-1",
      status: "completed",
      summary: "ok",
      output_file: "",
      uuid: "u-r8-6",
      session_id: "sess-r8",
    });
    expect(lifecycleCount()).toBe(beforeBashCount);
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);
  });

  test("round9: guards late task_progress, blank IDs, stale background snapshots, and overlapping hydration", async () => {
    let releaseLiveHydration!: () => void;
    const liveHydrationGate = new Promise<void>((resolve) => {
      releaseLiveHydration = resolve;
    });
    let callIdx = 0;
    const { tracker, events } = createTestTracker({
      sessionId: "sess-r9",
      getSubagentMessagesFn: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          await liveHydrationGate;
          return [
            {
              type: "assistant",
              message: { content: [{ type: "text", text: "stale step" }] },
            },
          ] as never;
        }
        return [] as never;
      },
    });
    const turn = createTurn("turn-r9");
    const lifecycles = () =>
      events.filter((ev) => ev.type === "subagentLifecycle");

    // Blank task_id and tool_use_id are ignored.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_progress",
      task_id: "   ",
      description: "blank",
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: 0 },
      uuid: "u-r9-blank-1",
      session_id: "sess-r9",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "   ",
      status: "completed",
      summary: "blank",
      output_file: "",
      uuid: "u-r9-blank-2",
      session_id: "sess-r9",
    });
    expect(lifecycles()).toHaveLength(0);

    // Start live hydration, then settle subagent before live hydration resolves.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r9-1",
      tool_use_id: "tool-r9-1",
      task_type: "local_agent",
      is_backgrounded: true,
      description: "working",
      uuid: "u-r9-1",
      session_id: "sess-r9",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_progress",
      task_id: "sub-r9-1",
      tool_use_id: "tool-r9-1",
      summary: "reading",
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: 1 },
      uuid: "u-r9-2",
      session_id: "sess-r9",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-r9-1",
      tool_use_id: "tool-r9-1",
      status: "completed",
      summary: "final done",
      output_file: "",
      uuid: "u-r9-3",
      session_id: "sess-r9",
    });
    const afterSettle = lifecycles().length;
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_progress",
      task_id: "sub-r9-1",
      tool_use_id: "tool-r9-1",
      summary: "late step",
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: 2 },
      uuid: "u-r9-4",
      session_id: "sess-r9",
    });
    expect(lifecycles()).toHaveLength(afterSettle);

    // Stale background_tasks_changed must not reactivate settled task IDs.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "sub-r9-1", task_type: "local_agent" }],
      uuid: "u-r9-5",
      session_id: "sess-r9",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(false);

    releaseLiveHydration();
    await tracker.settlePendingHydrations(200);
    const last = lifecycles().at(-1);
    expect(last?.type === "subagentLifecycle" && last.update.canCancel).toBe(
      false,
    );
    expect(
      last?.type === "subagentLifecycle" && last.update.currentStepSummary,
    ).toBe("final done");
  });

  test("round10: background_tasks_changed retains tracked subagent missing task_type/subagent_type", () => {
    const { tracker } = createTestTracker();
    const turn = createTurn("turn-r10");
    tracker.registerAgentToolCall(turn, "tool-r10", "Agent", {
      subagent_type: "Explore",
      description: "Scan files",
      prompt: "Scan",
      run_in_background: true,
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r10-1",
      tool_use_id: "tool-r10",
      task_type: "local_agent",
      is_backgrounded: true,
      description: "scanning",
      uuid: "u-r10-1",
      session_id: "sess-r10",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "sub-r10-1" },
        { task_id: "sub-r10-ambient", ambient: true },
        { task_id: "shell-r10-1", task_type: "local_bash" },
      ],
      uuid: "u-r10-2",
      session_id: "sess-r10",
    });
    expect(tracker.hasActiveBackgroundSubagents()).toBe(true);
  });

  test("round11: caches ambient/skip_transcript IDs, keeps terminal status on late notify, and keeps waiting on late started", async () => {
    let hydrated = 0;
    const { tracker, events } = createTestTracker({
      sessionId: "sess-r11",
      getSubagentMessagesFn: async () => {
        hydrated += 1;
        return [] as never;
      },
    });
    const turn = createTurn("turn-r11");
    const lifecycles = () =>
      events.filter((ev) => ev.type === "subagentLifecycle");

    // 1. Ambient task_started followed by task_progress must emit zero lifecycle events.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "ambient-r11",
      ambient: true,
      description: "ambient task",
      uuid: "u-r11-amb-1",
      session_id: "sess-r11",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_progress",
      task_id: "ambient-r11",
      summary: "still ambient",
      usage: { total_tokens: 0, tool_uses: 0, duration_ms: 1 },
      uuid: "u-r11-amb-2",
      session_id: "sess-r11",
    });
    expect(lifecycles()).toHaveLength(0);

    // 2. Late task_notification after failure must preserve failed status, error, and not re-hydrate.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r11-fail",
      tool_use_id: "tool-r11-fail",
      task_type: "local_agent",
      description: "failing task",
      uuid: "u-r11-fail-1",
      session_id: "sess-r11",
    });
    tracker.completeAgentToolCall(turn, "tool-r11-fail", true, "boom");
    await tracker.settlePendingHydrations(50);
    const hydratedBeforeLate = hydrated;
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-r11-fail",
      tool_use_id: "tool-r11-fail",
      status: "stopped",
      summary: "stopped late",
      output_file: "",
      uuid: "u-r11-fail-2",
      session_id: "sess-r11",
    });
    await tracker.settlePendingHydrations(50);
    expect(hydrated).toBe(hydratedBeforeLate);
    const settled = lifecycles()
      .filter(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "sub-r11-fail",
      )
      .at(-1);
    expect(settled?.type === "subagentLifecycle" && settled.update.status).toBe(
      "failed",
    );
    expect(settled?.type === "subagentLifecycle" && settled.update.error).toBe(
      "boom",
    );

    // 3. Out-of-order task_started while waiting must keep status === "waiting".
    tracker.beginInteraction(turn, "req-r11", "sub-r11-wait");
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r11-wait",
      task_type: "local_agent",
      description: "late start",
      uuid: "u-r11-wait-1",
      session_id: "sess-r11",
    });
    const waitEvent = lifecycles()
      .filter(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "sub-r11-wait",
      )
      .at(-1);
    expect(
      waitEvent?.type === "subagentLifecycle" && waitEvent.update.status,
    ).toBe("waiting");
  });

  test("round12: overlapping hydration skips settled tool start, LRU eviction cleans liveBackgroundTasks, and non-subagent notifications are ignored", async () => {
    // 1. Overlapping live/final hydration never regresses a settled tool to running, and stale runs drop.
    let releaseStaleHydration!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleHydration = resolve;
    });
    const hydEvents: BridgeEvent[] = [];
    const hydratedKeys = new LRUCache<string, true>({
      max: MAX_SUBAGENT_HYDRATED_KEYS,
    });
    const hydState = {
      hydratedKeys,
      knownToolIds: new Set<string>(),
      emittedAssistantText: false,
    };
    const liveRun = hydrateClaudeSubagentHistory({
      emit: (ev) => hydEvents.push(ev),
      sessionId: "sess-r12-hyd",
      cwd: process.cwd(),
      turnId: "turn-r12-hyd",
      nativeSubagentId: "sub-r12-hyd",
      agentId: "sub-r12-hyd",
      settleOpenTools: false,
      isTurnStillActive: () => false,
      state: hydState,
      getSubagentMessagesFn: async () => {
        await staleGate;
        return [
          {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tool-stale-1",
                  name: "Read",
                  input: { file_path: "stale.ts" },
                },
              ],
            },
          },
        ] as never;
      },
    });
    const directFinal = await hydrateClaudeSubagentHistory({
      emit: (ev) => hydEvents.push(ev),
      sessionId: "sess-r12-hyd",
      cwd: process.cwd(),
      turnId: "turn-r12-hyd",
      nativeSubagentId: "sub-r12-hyd",
      agentId: "sub-r12-hyd",
      settleOpenTools: true,
      isTurnStillActive: () => true,
      state: hydState,
      getSubagentMessagesFn: async () =>
        [
          {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tool-settled-1",
                  name: "Read",
                  input: { file_path: "a.ts" },
                },
              ],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-settled-1",
                  content: "contents",
                  is_error: false,
                },
              ],
            },
          },
        ] as never,
    });
    expect(directFinal.emittedCount).toBe(1);
    const lateLive = await hydrateClaudeSubagentHistory({
      emit: (ev) => hydEvents.push(ev),
      sessionId: "sess-r12-hyd",
      cwd: process.cwd(),
      turnId: "turn-r12-hyd",
      nativeSubagentId: "sub-r12-hyd",
      agentId: "sub-r12-hyd",
      settleOpenTools: false,
      isTurnStillActive: () => true,
      state: hydState,
      getSubagentMessagesFn: async () =>
        [
          {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tool-settled-1",
                  name: "Read",
                  input: { file_path: "a.ts" },
                },
              ],
            },
          },
        ] as never,
    });
    expect(lateLive.emittedCount).toBe(0);
    releaseStaleHydration();
    expect((await liveRun).emittedCount).toBe(0);
    const toolDeltas = hydEvents.filter(
      (ev) => ev.type === "subagentItemDelta" && ev.delta.kind === "tool_call",
    );
    expect(
      toolDeltas.some(
        (ev) =>
          ev.type === "subagentItemDelta" &&
          ev.delta.itemId === "tool:tool-stale-1",
      ),
    ).toBe(false);
    const settledToolStatuses = toolDeltas
      .filter(
        (ev) =>
          ev.type === "subagentItemDelta" &&
          ev.delta.itemId === "tool:tool-settled-1",
      )
      .map((ev) => (ev.type === "subagentItemDelta" ? ev.delta.status : null));
    expect(settledToolStatuses).toEqual(["completed"]);

    // 2. Evicting an active background subagent removes it from liveBackgroundTasks.
    const { tracker: evictTracker } = createTestTracker();
    const evictTurn = createTurn("turn-r12-evict");
    evictTracker.consumeTaskSystemMessage(evictTurn, {
      type: "system",
      subtype: "task_started",
      task_id: "bg-0",
      task_type: "local_agent",
      is_backgrounded: true,
      description: "old active",
      uuid: "u-ev-0",
      session_id: "sess-r12-ev",
    });
    for (let i = 1; i <= MAX_TRACKED_SUBAGENTS; i += 1) {
      evictTracker.consumeTaskSystemMessage(evictTurn, {
        type: "system",
        subtype: "task_started",
        task_id: `bg-${i}`,
        task_type: "local_agent",
        is_backgrounded: true,
        description: `bg ${i}`,
        uuid: `u-ev-s-${i}`,
        session_id: "sess-r12-ev",
      });
      evictTracker.consumeTaskSystemMessage(evictTurn, {
        type: "system",
        subtype: "task_notification",
        task_id: `bg-${i}`,
        status: "completed",
        summary: "done",
        output_file: "",
        uuid: `u-ev-n-${i}`,
        session_id: "sess-r12-ev",
      });
    }
    expect(evictTracker.hasActiveBackgroundSubagents()).toBe(false);

    // 3. onTaskNotification ignores local_bash and unfinished_at_resume without subagent task_type.
    const { tracker: notifyTracker, events: notifyEvents } =
      createTestTracker();
    const notifyTurn = createTurn("turn-r12-notify");
    notifyTracker.consumeTaskSystemMessage(notifyTurn, {
      type: "system",
      subtype: "task_notification",
      task_id: "bash-r12",
      task_type: "local_bash",
      status: "completed",
      summary: "shell done",
      output_file: "",
      uuid: "u-r12-n1",
      session_id: "sess-r12-n",
    } as never);
    notifyTracker.consumeTaskSystemMessage(notifyTurn, {
      type: "system",
      subtype: "task_notification",
      task_id: "resume-r12",
      reason: "unfinished_at_resume",
      status: "stopped",
      summary: "abandoned",
      output_file: "",
      uuid: "u-r12-n2",
      session_id: "sess-r12-n",
    } as never);
    expect(
      notifyEvents.filter((ev) => ev.type === "subagentLifecycle"),
    ).toHaveLength(0);
  });

  test("round13: gates terminal backfill by status, keeps waiting in markAgentBackgrounded, and ignores late tool_progress", async () => {
    let hydrated = 0;
    const { tracker, events } = createTestTracker({
      sessionId: "sess-r13",
      getSubagentMessagesFn: async () => {
        hydrated += 1;
        return [] as never;
      },
    });
    const turn = createTurn("turn-r13");
    const lifecycles = () =>
      events.filter((ev) => ev.type === "subagentLifecycle");

    // 1. Completed subagent ignores error backfill from a late failed notification.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r13-done",
      tool_use_id: "tool-r13-done",
      task_type: "local_agent",
      description: "Done task",
      uuid: "u-r13-1",
      session_id: "sess-r13",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-r13-done",
      tool_use_id: "tool-r13-done",
      status: "completed",
      summary: "",
      output_file: "",
      uuid: "u-r13-2",
      session_id: "sess-r13",
    });
    await tracker.settlePendingHydrations(50);
    const afterDone = lifecycles().length;
    const hydBeforeLate = hydrated;
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-r13-done",
      tool_use_id: "tool-r13-done",
      status: "failed",
      summary: "late failure",
      output_file: "",
      uuid: "u-r13-3",
      session_id: "sess-r13",
    });
    tracker.consumeNestedToolProgress(turn, {
      type: "tool_progress",
      parent_tool_use_id: "tool-r13-done",
      tool_use_id: "late-read-1",
      tool_name: "Read",
      elapsed_time_seconds: 1,
      uuid: "u-r13-4",
      session_id: "sess-r13",
    } as never);
    await tracker.settlePendingHydrations(50);
    expect(lifecycles()).toHaveLength(afterDone);
    expect(hydrated).toBe(hydBeforeLate);

    // 2. Failed subagent ignores final summary backfill from a late completed notification.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r13-fail",
      tool_use_id: "tool-r13-fail",
      task_type: "local_agent",
      description: "Fail task",
      uuid: "u-r13-5",
      session_id: "sess-r13",
    });
    tracker.completeAgentToolCall(turn, "tool-r13-fail", true, "boom");
    await tracker.settlePendingHydrations(50);
    const afterFail = lifecycles().length;
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-r13-fail",
      tool_use_id: "tool-r13-fail",
      status: "completed",
      summary: "contradictory success",
      output_file: "",
      uuid: "u-r13-6",
      session_id: "sess-r13",
    });
    expect(lifecycles()).toHaveLength(afterFail);

    // 3. markAgentBackgrounded keeps waiting status intact.
    tracker.beginInteraction(turn, "req-r13-wait", "sub-r13-wait");
    tracker.markAgentBackgrounded(turn, "tool-r13-wait", "sub-r13-wait");
    const lastWait = lifecycles()
      .filter(
        (ev) =>
          ev.type === "subagentLifecycle" &&
          ev.update.nativeSubagentId === "sub-r13-wait",
      )
      .at(-1);
    expect(
      lastWait?.type === "subagentLifecycle" && lastWait.update.status,
    ).toBe("waiting");

    // 4. Late completed task_notification backfills and emits final-summary text when prior hydration was empty.
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-r14-late-summary",
      tool_use_id: "tool-r14-late-summary",
      task_type: "local_agent",
      description: "Late summary task",
      uuid: "u-r14-1",
      session_id: "sess-r13",
    });
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_updated",
      task_id: "sub-r14-late-summary",
      patch: { status: "completed" },
      uuid: "u-r14-2",
      session_id: "sess-r13",
    });
    await tracker.settlePendingHydrations(50);
    tracker.consumeTaskSystemMessage(turn, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-r14-late-summary",
      tool_use_id: "tool-r14-late-summary",
      status: "completed",
      summary: "Backfilled final answer",
      output_file: "",
      uuid: "u-r14-3",
      session_id: "sess-r13",
    });
    const finalSummaryDelta = events.find(
      (ev) =>
        ev.type === "subagentItemDelta" &&
        ev.delta.nativeSubagentId === "sub-r14-late-summary" &&
        ev.delta.itemId === "final-summary",
    );
    expect(
      finalSummaryDelta?.type === "subagentItemDelta" &&
        finalSummaryDelta.delta.textDelta,
    ).toBe("Backfilled final answer");
  });
});
