// Unit tests for Claude SDK bridge native session listing and read-only history normalization.
import { describe, expect, test } from "bun:test";
import type {
  SDKSessionInfo,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  normalizeClaudeSessionMessages,
  runClaudeListSessions,
  runClaudeReadSessionHistory,
} from "../src/sessions";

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
      nativeSession: "sess-claude-1",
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
      { nativeSession: "sess-1", dir: "/repo/pamu" },
      {
        listSessions: async () => [],
        getSessionMessages: async () => messages,
      },
    );
    expect(history.turns).toHaveLength(1);
    expect(history.title).toBe("Check Cargo.toml");
  });
});
