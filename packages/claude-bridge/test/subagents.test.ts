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
    expect(stopped).toEqual(["a-0", "task-alias-host"]);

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
});
