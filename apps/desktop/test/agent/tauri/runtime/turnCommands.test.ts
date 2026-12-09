/**
 * Seam unit tests for the turn command shard `createTurnCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names and packed vs expanded payload shapes for turn
 * submission, interaction replies, snapshots, and history pages, and the streaming Channel
 * subscription of `subscribeThread` with idempotent unsubscribe, all against the injectable in-memory
 * `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import type { StreamMessage } from "@pamu/contracts";
import type { TauriChannel } from "@/agent/tauri/bridge";
import { createTurnCommands } from "@/agent/tauri/runtime/turnCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createTurnCommands", () => {
  test("sends exact command names and packed vs expanded argument shapes for turn submission", async () => {
    const fake = createFakeTauriBridge();
    const commands = createTurnCommands(fake.bridge);

    await commands.sendTurn({
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "hello",
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_send",
        args: {
          threadId: "thread-1",
          turnId: "turn-1",
          prompt: "hello",
          input: null,
        },
      },
    ]);
  });

  test("sends exact command names and expanded payloads for history, interaction, and snapshot commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createTurnCommands(fake.bridge);

    await commands.getThreadHistoryPage({
      threadId: "thread-1",
      cursor: "cursor-1",
      direction: "newer",
    });
    await commands.getThreadHistoryAroundTurn({
      threadId: "thread-1",
      turnId: "turn-1",
    });
    await commands.respondInteraction({
      threadId: "thread-1",
      requestId: "request-1",
      reply: { type: "choose", optionId: "allow" },
    });
    await commands.fetchThreadSnapshot("thread-1");

    expect(fake.invokes).toEqual([
      {
        command: "agent_get_thread_history_page",
        args: { threadId: "thread-1", cursor: "cursor-1", direction: "newer" },
      },
      {
        command: "agent_get_thread_history_around_turn",
        args: { threadId: "thread-1", turnId: "turn-1" },
      },
      {
        command: "agent_respond",
        args: {
          threadId: "thread-1",
          requestId: "request-1",
          reply: { type: "choose", optionId: "allow" },
        },
      },
      { command: "agent_snapshot", args: { threadId: "thread-1" } },
    ]);
  });

  test("wires subscribeThread through the agent_subscribe Channel and unsubscribes idempotently", async () => {
    const channelRef: { current: TauriChannel<StreamMessage> | null } = {
      current: null,
    };
    const fake = createFakeTauriBridge({
      handlers: {
        agent_subscribe: (args) => {
          channelRef.current = args?.events as TauriChannel<StreamMessage>;
        },
      },
    });
    const commands = createTurnCommands(fake.bridge);

    const received: StreamMessage[] = [];
    const handle = await commands.subscribeThread("thread-9", (message) => {
      received.push(message);
    });

    expect(handle.subscriptionId).toBe("sub-1");
    expect(fake.invokes[0]?.command).toBe("agent_subscribe");
    expect(fake.invokes[0]?.args?.threadId).toBe("thread-9");
    expect(fake.invokes[0]?.args?.subscriptionId).toBe("sub-1");
    expect(channelRef.current).not.toBeNull();

    const streamMessage: StreamMessage = {
      type: "event",
      seq: 2,
      change: {
        type: "textDelta",
        turnId: "turn-1",
        itemId: "item-1",
        text: "hello",
      },
    };
    channelRef.current?.onmessage(streamMessage);
    expect(received).toEqual([streamMessage]);

    await handle.unsubscribe();
    await handle.unsubscribe();
    // Messages delivered after unsubscribe are ignored and `agent_unsubscribe` runs only once.
    channelRef.current?.onmessage(streamMessage);
    expect(received).toHaveLength(1);
    expect(
      fake.invokes.filter((entry) => entry.command === "agent_unsubscribe"),
    ).toEqual([
      { command: "agent_unsubscribe", args: { subscriptionId: "sub-1" } },
    ]);
  });
});
