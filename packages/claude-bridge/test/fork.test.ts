/**
 * Contract tests for Claude Code bridge native session forking via SDK `forkSession`
 * and `getSessionMessages`, covering whole-session fork, turn-level ordinal resolution,
 * explicit native message UUID cutoff, and error classification.
 */
import { describe, expect, test } from "bun:test";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeForkError,
  resolveClaudeTurnCutoffMessageId,
  runClaudeForkSession,
} from "@/standalone/fork";

// Creates one minimal SessionMessage fixture for turn-boundary lookup tests.
function msg(
  type: "user" | "assistant" | "system",
  uuid: string,
  parentToolUseId: string | null = null,
): SessionMessage {
  return {
    type,
    uuid,
    session_id: "11111111-1111-4111-8111-111111111111",
    message: {
      role: type === "assistant" ? "assistant" : "user",
      content: uuid,
    },
    parent_tool_use_id: parentToolUseId,
    parent_agent_id: null,
  };
}

describe("Claude bridge native session fork", () => {
  test("resolves 1-based turn ordinals to the final top-level assistant message of that turn", () => {
    const messages: SessionMessage[] = [
      msg("user", "u1"),
      msg("assistant", "a1-tool"),
      msg("assistant", "subagent-msg", "toolu_sub"),
      msg("assistant", "a1-final"),
      msg("user", "u2"),
      msg("assistant", "a2-final"),
      msg("user", "u3"),
    ];

    expect(resolveClaudeTurnCutoffMessageId(messages, 1)).toBe("a1-final");
    expect(resolveClaudeTurnCutoffMessageId(messages, 2)).toBe("a2-final");
    expect(resolveClaudeTurnCutoffMessageId(messages, 3)).toBe("u3");
    expect(resolveClaudeTurnCutoffMessageId(messages, 4)).toBeNull();
    expect(resolveClaudeTurnCutoffMessageId(messages, 0)).toBeNull();
  });

  test("skips tool_result-only user records when resolving turn ordinals", () => {
    const toolResultMsg: SessionMessage = {
      type: "user",
      uuid: "u1-tool-result",
      session_id: "11111111-1111-4111-8111-111111111111",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call-1", content: "ok" },
        ],
      },
      parent_tool_use_id: null,
      parent_agent_id: null,
    };
    const messages: SessionMessage[] = [
      msg("user", "u1"),
      msg("assistant", "a1-tool"),
      toolResultMsg,
      msg("assistant", "a1-final"),
      msg("user", "u2"),
      msg("assistant", "a2-final"),
    ];

    expect(resolveClaudeTurnCutoffMessageId(messages, 1)).toBe("a1-final");
    expect(resolveClaudeTurnCutoffMessageId(messages, 2)).toBe("a2-final");
  });

  test("forks whole session directly without fetching session messages", async () => {
    const calls: Array<{ sessionId: string; options: unknown }> = [];
    let getMessagesCalled = false;

    const result = await runClaudeForkSession(
      {
        sourceNativeSessionId: "11111111-1111-4111-8111-111111111111",
        workspace: "/repo",
        title: "Branch A",
      },
      {
        getSessionMessages: async () => {
          getMessagesCalled = true;
          return [];
        },
        forkSession: async (sessionId, options) => {
          calls.push({ sessionId, options });
          return { sessionId: "22222222-2222-4222-8222-222222222222" };
        },
      },
    );

    expect(getMessagesCalled).toBe(false);
    expect(calls).toEqual([
      {
        sessionId: "11111111-1111-4111-8111-111111111111",
        options: { dir: "/repo", title: "Branch A" },
      },
    ]);
    expect(result).toEqual({
      nativeSessionId: "22222222-2222-4222-8222-222222222222",
      title: "Branch A",
    });
  });

  test("forks at specific turn ordinal by resolving upToMessageId via getSessionMessages", async () => {
    const forkCalls: Array<{ sessionId: string; options: unknown }> = [];

    const result = await runClaudeForkSession(
      {
        sourceNativeSessionId: "11111111-1111-4111-8111-111111111111",
        workspace: "/repo",
        upToTurnOrdinal: 2,
      },
      {
        getSessionMessages: async () => [
          msg("user", "u1"),
          msg("assistant", "a1"),
          msg("user", "u2"),
          msg("assistant", "a2-step1"),
          msg("assistant", "a2-final"),
          msg("user", "u3"),
          msg("assistant", "a3"),
        ],
        forkSession: async (sessionId, options) => {
          forkCalls.push({ sessionId, options });
          return { sessionId: "33333333-3333-4333-8333-333333333333" };
        },
      },
    );

    expect(forkCalls).toEqual([
      {
        sessionId: "11111111-1111-4111-8111-111111111111",
        options: { dir: "/repo", upToMessageId: "a2-final" },
      },
    ]);
    expect(result.nativeSessionId).toBe("33333333-3333-4333-8333-333333333333");
  });

  test("classifies missing source session and out-of-range turn as not_found", async () => {
    await expect(
      runClaudeForkSession(
        {
          sourceNativeSessionId: "11111111-1111-4111-8111-111111111111",
          workspace: "/repo",
        },
        {
          getSessionMessages: async () => [],
          forkSession: async () => {
            throw new Error("Session 11111111 not found in project directory");
          },
        },
      ),
    ).rejects.toMatchObject({
      kind: "not_found",
    } satisfies Partial<ClaudeForkError>);

    await expect(
      runClaudeForkSession(
        {
          sourceNativeSessionId: "11111111-1111-4111-8111-111111111111",
          workspace: "/repo",
          upToTurnOrdinal: 5,
        },
        {
          getSessionMessages: async () => [
            msg("user", "u1"),
            msg("assistant", "a1"),
          ],
          forkSession: async () => ({ sessionId: "never" }),
        },
      ),
    ).rejects.toMatchObject({
      kind: "not_found",
    } satisfies Partial<ClaudeForkError>);
  });
});
