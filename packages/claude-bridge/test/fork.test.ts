/**
 * Contract tests for Claude Code bridge native session forking via SDK `forkSession`
 * and `getSessionMessages`, covering whole-session fork, turn-level ordinal resolution,
 * explicit native message UUID cutoff, and error classification.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeForkError,
  encodeClaudeProjectDirName,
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

  test("relocates forked session JSONL into targetWorkspace project dir and rewrites cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "pamu-claude-fork-wt-"));
    try {
      const configDir = join(root, "claude-config");
      const sourceWs = join(root, "repo-main");
      const targetWs = join(root, "worktrees", "feature-branch");
      mkdirSync(sourceWs, { recursive: true });
      mkdirSync(targetWs, { recursive: true });
      const canonicalSource = realpathSync(sourceWs);
      const canonicalTarget = realpathSync(targetWs);
      const forkedId = "44444444-4444-4444-8444-444444444444";
      const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };

      const sourceProjectDir = join(
        configDir,
        "projects",
        encodeClaudeProjectDirName(canonicalSource, configDir, env),
      );
      const targetProjectDir = join(
        configDir,
        "projects",
        encodeClaudeProjectDirName(canonicalTarget, configDir, env),
      );
      const sourceForkedFile = join(sourceProjectDir, `${forkedId}.jsonl`);
      const targetForkedFile = join(targetProjectDir, `${forkedId}.jsonl`);

      const result = await runClaudeForkSession(
        {
          sourceNativeSessionId: "11111111-1111-4111-8111-111111111111",
          workspace: sourceWs,
          targetWorkspace: targetWs,
          title: "Worktree fork",
        },
        {
          env,
          getSessionMessages: async () => [],
          forkSession: async () => {
            mkdirSync(sourceProjectDir, { recursive: true });
            const lines = [
              JSON.stringify({
                type: "user",
                uuid: "u1",
                sessionId: forkedId,
                cwd: canonicalSource,
                message: { role: "user", content: "hello" },
              }),
              JSON.stringify({
                type: "assistant",
                uuid: "a1",
                sessionId: forkedId,
                cwd: canonicalSource,
                message: { role: "assistant", content: "hi" },
              }),
              JSON.stringify({
                type: "custom-title",
                customTitle: "Worktree fork",
                sessionId: forkedId,
              }),
            ];
            writeFileSync(sourceForkedFile, `${lines.join("\n")}\n`, "utf8");
            return { sessionId: forkedId };
          },
        },
      );

      expect(result).toEqual({
        nativeSessionId: forkedId,
        title: "Worktree fork",
      });
      expect(existsSync(sourceForkedFile)).toBe(false);
      expect(existsSync(targetForkedFile)).toBe(true);

      const relocatedLines = readFileSync(targetForkedFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(relocatedLines).toHaveLength(3);
      expect(relocatedLines[0]?.cwd).toBe(canonicalTarget);
      expect(relocatedLines[1]?.cwd).toBe(canonicalTarget);
      expect(relocatedLines[2]?.customTitle).toBe("Worktree fork");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails fast with protocol error when targetWorkspace differs but forked JSONL is missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "pamu-claude-fork-miss-"));
    try {
      const configDir = join(root, "claude-config");
      const sourceWs = join(root, "repo-main");
      const targetWs = join(root, "repo-wt");
      mkdirSync(sourceWs, { recursive: true });
      mkdirSync(targetWs, { recursive: true });
      const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };

      await expect(
        runClaudeForkSession(
          {
            sourceNativeSessionId: "11111111-1111-4111-8111-111111111111",
            workspace: sourceWs,
            targetWorkspace: targetWs,
          },
          {
            env,
            getSessionMessages: async () => [],
            forkSession: async () => ({
              sessionId: "55555555-5555-4555-8555-555555555555",
            }),
          },
        ),
      ).rejects.toMatchObject({
        kind: "protocol",
      } satisfies Partial<ClaudeForkError>);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("encodes short and >200-char project directory names deterministically like Claude SDK", () => {
    expect(encodeClaudeProjectDirName("/Users/dev/my_app")).toBe(
      "-Users-dev-my-app",
    );
    const longPath = `/workspace/${"segment_".repeat(30)}end`;
    const encoded = encodeClaudeProjectDirName(longPath);
    expect(
      encoded.startsWith(
        `${longPath.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200)}-`,
      ),
    ).toBe(true);
    expect(encoded.length).toBeGreaterThan(201);
  });
});
