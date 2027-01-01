/**
 * Boundary validation tests for stdin JSON parsers in `packages/claude-bridge/src/commands.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_STANDALONE_STDIN_BYTES,
  parseBridgeControlCommand,
  parseClaudeForkInput,
  parseClaudeListSessionsInput,
  parseClaudeReadHistoryInput,
  readBoundedStreamText,
} from "@/commands";
import {
  consumeResultMessage,
  consumeSteerLifecycle,
  rejectUndrainedSteers,
} from "@/session/query";
import { createTurn } from "@/turn/turns";

describe("claude-bridge stdin command parsers", () => {
  test("parses valid bridge control commands", () => {
    expect(parseBridgeControlCommand('{"type":"shutdown"}')).toEqual({
      type: "shutdown",
    });
    expect(
      parseBridgeControlCommand(
        JSON.stringify({
          type: "initSession",
          permissionMode: "auto_edit",
          modelId: "claude-sonnet",
          reasoningEffort: null,
        }),
      ),
    ).toEqual({
      type: "initSession",
      permissionMode: "auto_edit",
      modelId: "claude-sonnet",
      reasoningEffort: null,
      mcpServers: undefined,
    });
    expect(
      parseBridgeControlCommand(
        JSON.stringify({
          type: "start",
          turnId: "turn-1",
          input: {
            prompt: "hello",
            attachments: [],
            references: [],
            permissionMode: "ask",
            modelId: null,
            reasoningEffort: null,
          },
        }),
      ),
    ).toMatchObject({ type: "start", turnId: "turn-1" });
    expect(
      parseBridgeControlCommand(
        JSON.stringify({
          type: "respond",
          requestId: "req-1",
          reply: { type: "choose", optionId: "allow" },
        }),
      ),
    ).toEqual({
      type: "respond",
      requestId: "req-1",
      reply: { type: "choose", optionId: "allow" },
    });
    expect(
      parseBridgeControlCommand(
        JSON.stringify({
          type: "steer",
          turnId: "turn-1",
          steerId: "steer-1",
          input: {
            prompt: "focus on tests",
            attachments: [],
            references: [],
            permissionMode: "ask",
            modelId: null,
            reasoningEffort: null,
          },
        }),
      ),
    ).toMatchObject({ type: "steer", turnId: "turn-1", steerId: "steer-1" });
  });

  test("tracks steer lifecycle started, cancelled, and echoed user_message_uuid", () => {
    const emitted: unknown[] = [];
    const ctx = { emit: (event: unknown) => emitted.push(event) };
    const turn = {
      id: "turn-1",
      pendingSteers: new Set(["st-1", "st-2", "st-3"]),
    };

    expect(
      consumeSteerLifecycle(ctx, turn, {
        type: "system",
        subtype: "command_lifecycle",
        command_uuid: "st-1",
        state: "started",
      }),
    ).toBe(true);
    expect(turn.pendingSteers.has("st-1")).toBe(false);
    expect(emitted).toHaveLength(0);

    expect(
      consumeSteerLifecycle(ctx, turn, {
        type: "system",
        subtype: "command_lifecycle",
        command_uuid: "st-2",
        state: "cancelled",
      }),
    ).toBe(true);
    expect(turn.pendingSteers.has("st-2")).toBe(false);
    expect(emitted).toEqual([
      {
        type: "steerRejected",
        turnId: "turn-1",
        steerId: "st-2",
        reason: "Claude steer cancelled",
      },
    ]);

    expect(
      consumeSteerLifecycle(ctx, turn, {
        type: "user",
        user_message_uuid: "st-3",
      }),
    ).toBe(false);
    expect(turn.pendingSteers.has("st-3")).toBe(false);
  });

  test("rejects malformed bridge control commands at the boundary", () => {
    expect(() => parseBridgeControlCommand("[]")).toThrow(/bridge command/);
    expect(() => parseBridgeControlCommand('{"type":"unknown"}')).toThrow(
      /bridge command\.type/,
    );
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({
          type: "initSession",
          permissionMode: "invalid_mode",
        }),
      ),
    ).toThrow(/permissionMode/);
    expect(() =>
      parseBridgeControlCommand('{"type":"interrupt","turnId":123}'),
    ).toThrow(/turnId/);
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({
          type: "start",
          turnId: "turn-1",
          input: {
            prompt: "hello",
            attachments: [{ id: "att-1" }],
            references: [],
            permissionMode: "ask",
          },
        }),
      ),
    ).toThrow(/attachments/);
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({
          type: "start",
          turnId: "turn-1",
          input: {
            prompt: "hello",
            attachments: [],
            references: [{ relativePath: "a.ts", label: "a", kind: "symlink" }],
            permissionMode: "ask",
          },
        }),
      ),
    ).toThrow(/references/);
    expect(() =>
      parseBridgeControlCommand(
        JSON.stringify({
          type: "respond",
          requestId: "req-1",
          reply: { type: "answer", answers: { q1: { type: "invalid" } } },
        }),
      ),
    ).toThrow(/answers/);
  });

  test("validates standalone fork, list-sessions, and read-session-history inputs", () => {
    expect(
      parseClaudeForkInput(
        JSON.stringify({
          sourceNativeSessionId: "sess-1",
          workspace: "/work/repo",
          upToTurnOrdinal: 2,
        }),
      ),
    ).toMatchObject({
      sourceNativeSessionId: "sess-1",
      workspace: "/work/repo",
      upToTurnOrdinal: 2,
    });
    expect(() => parseClaudeForkInput('{"sourceNativeSessionId":"s"}')).toThrow(
      /workspace/,
    );

    expect(parseClaudeListSessionsInput("")).toEqual({});
    expect(
      parseClaudeListSessionsInput('{"dir":"/work","limit":10,"offset":0}'),
    ).toEqual({
      dir: "/work",
      limit: 10,
      offset: 0,
    });
    expect(() => parseClaudeListSessionsInput('{"limit":"ten"}')).toThrow(
      /limit/,
    );

    expect(
      parseClaudeReadHistoryInput('{"nativeSessionId":"sess-1","dir":null}'),
    ).toEqual({
      nativeSessionId: "sess-1",
      dir: null,
    });
    expect(() => parseClaudeReadHistoryInput("{}")).toThrow(/nativeSessionId/);
  });

  test("readBoundedStreamText enforces exact byte limit and rejects oversized standalone stdin", async () => {
    async function* chunks(items: Array<Buffer | string>) {
      for (const item of items) yield item;
    }

    expect(MAX_STANDALONE_STDIN_BYTES).toBe(4 * 1024 * 1024);
    const exact = await readBoundedStreamText(
      chunks(["  ", Buffer.from("hello", "utf8"), "  "]),
      9,
    );
    expect(exact).toBe("hello");

    await expect(
      readBoundedStreamText(
        chunks([Buffer.alloc(5, 0x61), Buffer.alloc(6, 0x62)]),
        10,
      ),
    ).rejects.toThrow(/exceeded maximum limit of 10 bytes/);
  });

  test("suppresses aborted_streaming result after steer started and rejects undrained steers on completion", () => {
    const emitted: unknown[] = [];
    const ctx = { emit: (event: unknown) => emitted.push(event) };
    const turn = createTurn("turn-steer-race");
    turn.pendingSteers.add("st-1");
    turn.steeringInFlight = true;
    turn.hasEmittedText = true;
    turn.writing = true;

    // command_lifecycle "started" empties pendingSteers before aborted_streaming arrives.
    consumeSteerLifecycle(ctx, turn, {
      type: "system",
      subtype: "command_lifecycle",
      command_uuid: "st-1",
      state: "started",
    });
    expect(turn.pendingSteers.size).toBe(0);
    expect(turn.steeringInFlight).toBe(true);

    const abortedOutcome = consumeResultMessage(
      ctx as never,
      {} as never,
      turn,
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_streaming",
      } as never,
    );
    expect(abortedOutcome).toBeUndefined();
    expect(turn.steeringInFlight).toBe(false);
    expect(turn.writing).toBe(false);
    expect(turn.needsTextSeparator).toBe(true);

    // Undrained steers left when a turn finishes emit steerRejected and signal run closure.
    turn.pendingSteers.add("st-undrained");
    const mustClose = rejectUndrainedSteers(ctx, turn);
    expect(mustClose).toBe(true);
    expect(turn.pendingSteers.size).toBe(0);
    expect(emitted).toEqual([
      {
        type: "steerRejected",
        turnId: "turn-steer-race",
        steerId: "st-undrained",
        reason: "Active Claude turn finished before steer was processed",
      },
    ]);
  });
});
