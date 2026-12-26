// Unit tests for Claude SDK bridge native session listing and read-only history normalization.
import { describe, expect, test } from "bun:test";
import type {
  SDKSessionInfo,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  NATIVE_SESSION_IMPORT_MAX_BYTES,
  NATIVE_SESSION_IMPORT_MAX_TURNS,
} from "@pamu/contracts";
import {
  applyClaudeHistoryBudget,
  normalizeClaudeSessionMessages,
  runClaudeListSessions,
  runClaudeReadSessionHistory,
} from "@/standalone/sessions";

describe("Claude bridge native session discovery & history", () => {
  test("passes includeWorktrees:false and maps SDKSessionInfo entries", async () => {
    let seenOptions: Record<string, unknown> | undefined;
    const rows = await runClaudeListSessions(
      { dir: "/repo/pamu", limit: 25, offset: 5 },
      {
        listSessions: async (options) => {
          seenOptions = options as Record<string, unknown>;
          return [
            {
              sessionId: "sess-claude-1",
              summary: "Inspect auth layer",
              lastModified: 1730000000000,
              customTitle: "Auth audit",
              firstPrompt: "Review auth middleware",
              cwd: "/repo/pamu",
              createdAt: 1729990000000,
            } satisfies SDKSessionInfo,
          ];
        },
        getSessionMessages: async () => [],
      },
    );

    expect(seenOptions).toEqual({
      dir: "/repo/pamu",
      limit: 25,
      offset: 5,
      includeWorktrees: false,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      nativeSessionId: "sess-claude-1",
      title: "Auth audit",
      preview: "Review auth middleware",
      workspacePath: "/repo/pamu",
      updatedAt: 1730000000000,
      createdAt: 1729990000000,
    });
  });

  test("normalizes main-chain user/assistant turns, excludes subagent/tool_result noise, and keeps compact tool summaries", async () => {
    const messages: SessionMessage[] = [
      {
        type: "user",
        uuid: "u-1",
        session_id: "sess-1",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "Check Cargo.toml" },
      },
      {
        type: "assistant",
        uuid: "a-1",
        session_id: "sess-1",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Reading the manifest." },
            {
              type: "tool_use",
              id: "tu-1",
              name: "Read",
              input: { file_path: "Cargo.toml" },
            },
          ],
        },
      },
      // Subagent message must be ignored.
      {
        type: "assistant",
        uuid: "sub-1",
        session_id: "sess-1",
        parent_tool_use_id: "tu-1",
        parent_agent_id: null,
        message: { role: "assistant", content: "Subagent private chatter" },
      },
      // Tool-result-only user message must NOT start a new turn.
      {
        type: "user",
        uuid: "tr-1",
        session_id: "sess-1",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-1",
              content: "HUGE RAW TOOL OUTPUT",
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "a-2",
        session_id: "sess-1",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Workspace has 12 crates." }],
        },
      },
    ];

    const turns = normalizeClaudeSessionMessages(messages);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      prompt: "Check Cargo.toml",
      response: "Reading the manifest.\n\nWorkspace has 12 crates.",
      nativeTurnRef: "a-2",
      toolSummaries: [
        {
          toolName: "Read",
          title: "Read: Cargo.toml",
          summary: "Cargo.toml",
        },
      ],
    });
    expect(JSON.stringify(turns)).not.toContain("HUGE RAW TOOL OUTPUT");
    expect(JSON.stringify(turns)).not.toContain("Subagent private chatter");

    const history = await runClaudeReadSessionHistory(
      { nativeSessionId: "sess-1", dir: "/repo/pamu" },
      {
        listSessions: async () => [],
        getSessionMessages: async () => messages,
      },
    );
    expect(history.turns).toHaveLength(1);
    expect(history.title).toBe("Check Cargo.toml");
    expect(history.truncated).toBe(false);
    expect(history.omittedTurns).toBe(0);
  });

  test("enforces 200-turn and 4 MiB read-side budgets on bridge history responses", async () => {
    const buildMessages = (count: number, bodySize = 16): SessionMessage[] => {
      const out: SessionMessage[] = [];
      for (let i = 1; i <= count; i += 1) {
        out.push({
          type: "user",
          uuid: `u-${i}`,
          session_id: "sess-big",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { role: "user", content: `prompt-${i}` },
        });
        out.push({
          type: "assistant",
          uuid: `a-${i}`,
          session_id: "sess-big",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: {
            role: "assistant",
            content: `reply-${i}-${"x".repeat(bodySize)}`,
          },
        });
      }
      return out;
    };

    // Exact 200-turn limit stays untruncated.
    const exact = await runClaudeReadSessionHistory(
      { nativeSessionId: "sess-exact", dir: "/repo/pamu" },
      {
        listSessions: async () => [],
        getSessionMessages: async () =>
          buildMessages(NATIVE_SESSION_IMPORT_MAX_TURNS),
      },
    );
    expect(exact.turns).toHaveLength(NATIVE_SESSION_IMPORT_MAX_TURNS);
    expect(exact.truncated).toBe(false);
    expect(exact.omittedTurns).toBe(0);

    // Over 200 turns drops oldest turns and preserves initial title.
    const overTurns = await runClaudeReadSessionHistory(
      { nativeSessionId: "sess-over-turns", dir: "/repo/pamu" },
      {
        listSessions: async () => [],
        getSessionMessages: async () =>
          buildMessages(NATIVE_SESSION_IMPORT_MAX_TURNS + 5),
      },
    );
    expect(overTurns.turns).toHaveLength(NATIVE_SESSION_IMPORT_MAX_TURNS);
    expect(overTurns.truncated).toBe(true);
    expect(overTurns.omittedTurns).toBe(5);
    expect(overTurns.title).toBe("prompt-1");
    expect(overTurns.turns[0]?.prompt).toBe("prompt-6");

    // Over 4 MiB byte payload truncates on the read side so serialized wire JSON stays <= 4 MiB.
    const overBytes = await runClaudeReadSessionHistory(
      { nativeSessionId: "sess-over-bytes", dir: "/repo/pamu" },
      {
        listSessions: async () => [],
        getSessionMessages: async () => buildMessages(6, 1024 * 1024),
      },
    );
    expect(overBytes.truncated).toBe(true);
    expect(overBytes.omittedTurns).toBeGreaterThanOrEqual(2);
    expect(
      Buffer.byteLength(
        JSON.stringify({ ok: true, history: overBytes }),
        "utf8",
      ),
    ).toBeLessThanOrEqual(NATIVE_SESSION_IMPORT_MAX_BYTES);

    // Single turn exceeding the budget is clamped in place without failing.
    const singleHuge = applyClaudeHistoryBudget(
      [
        {
          prompt: "p".repeat(2000),
          response: "r".repeat(2000),
          toolSummaries: [],
          nativeTurnRef: "a-1",
          startedAt: null,
          completedAt: null,
        },
      ],
      10,
      512,
    );
    expect(singleHuge.truncated).toBe(true);
    expect(singleHuge.omittedTurns).toBe(0);
    expect(singleHuge.turns).toHaveLength(1);
    expect(
      Buffer.byteLength(JSON.stringify(singleHuge.turns[0]), "utf8"),
    ).toBeLessThanOrEqual(512);

    // Tool-summary cap: exact 64 stays untruncated; 70 trims to 64 and flags truncated.
    const makeTools = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        toolName: "Read",
        title: `Read: file-${idx}`,
        summary: `file-${idx}`,
      }));
    const exactTools = applyClaudeHistoryBudget(
      [
        {
          prompt: "p",
          response: "r",
          toolSummaries: makeTools(64),
          nativeTurnRef: "t-exact",
          startedAt: null,
          completedAt: null,
        },
      ],
      10,
      65_536,
    );
    expect(exactTools.truncated).toBe(false);
    expect(exactTools.turns[0]?.toolSummaries).toHaveLength(64);

    const overTools = applyClaudeHistoryBudget(
      [
        {
          prompt: "p",
          response: "r",
          toolSummaries: makeTools(70),
          nativeTurnRef: "t-over",
          startedAt: null,
          completedAt: null,
        },
      ],
      10,
      65_536,
    );
    expect(overTools.truncated).toBe(true);
    expect(overTools.turns[0]?.toolSummaries).toHaveLength(64);

    // Exact serialized byte budget stays untruncated.
    const sampleTurn = {
      prompt: "hello",
      response: "world",
      toolSummaries: [],
      nativeTurnRef: "t-byte",
      startedAt: null,
      completedAt: null,
    };
    const exactWireBytes =
      Buffer.byteLength(JSON.stringify(sampleTurn), "utf8") + 1;
    const exactBytes = applyClaudeHistoryBudget(
      [sampleTurn],
      10,
      exactWireBytes,
    );
    expect(exactBytes.truncated).toBe(false);
    expect(exactBytes.omittedTurns).toBe(0);
    expect(exactBytes.turns).toHaveLength(1);

    const oneByteUnder = applyClaudeHistoryBudget(
      [sampleTurn],
      10,
      exactWireBytes - 1,
    );
    expect(oneByteUnder.truncated).toBe(true);
    expect(oneByteUnder.omittedTurns).toBe(0);

    // Malformed tool_use blocks (null name/input) must retain fallback tool summaries instead of dropping.
    const malformedTurns = normalizeClaudeSessionMessages([
      {
        type: "user",
        uuid: "u-m",
        session_id: "sess-mal",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "run tools" },
      },
      {
        type: "assistant",
        uuid: "a-m",
        session_id: "sess-mal",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", name: null, input: null },
            { type: "tool_use", name: "Bash", input: "not-an-object" },
          ],
        },
      },
    ]);
    expect(malformedTurns).toHaveLength(1);
    expect(malformedTurns[0]?.toolSummaries).toEqual([
      { toolName: "tool", title: "tool", summary: null },
      { toolName: "Bash", title: "Bash", summary: null },
    ]);
  });
});
