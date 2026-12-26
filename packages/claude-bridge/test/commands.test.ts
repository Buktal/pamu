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
});
