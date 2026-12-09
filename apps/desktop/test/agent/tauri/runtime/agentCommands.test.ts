/**
 * Seam unit tests for the Runtime command shard composer `createAgentCommands(bridge)` of the desktop adapter.
 * Verifies that every per-responsibility shard is composed into one `AgentTransport` over one bridge and
 * that rejections raised in different shards are decoded once into structured `CommandFailure` errors,
 * all against the injectable in-memory `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { CommandFailure } from "@/agent/errors";
import { createAgentCommands } from "@/agent/tauri/runtime";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createAgentCommands", () => {
  test("composes every Runtime command shard into one AgentTransport over one bridge", async () => {
    const fake = createFakeTauriBridge();
    const adapter = createAgentCommands(fake.bridge);

    await adapter.listProviders();
    await adapter.listWorkspaces();
    await adapter.listThreads();
    await adapter.sendTurn({
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "hello",
    });
    await adapter.cancelStagedAttachment("attachment-1");
    await adapter.getGitStatus("ws-1");
    await adapter.listThreadPullRequests("thread-1");
    await adapter.listManagedWorktrees("ws-1");
    await adapter.listTerminals();

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_providers",
      "agent_workspaces",
      "agent_threads",
      "agent_send",
      "agent_cancel_staged_attachment",
      "agent_git_status",
      "pr_list_thread_links",
      "agent_list_managed_worktrees",
      "agent_terminal_list",
    ]);
  });

  test("decodes structured envelopes and raw string rejections once into CommandFailure", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        agent_git_commit: () => {
          throw {
            code: "git_write_lease_busy",
            errorId: "err-lease-1",
            message: "Active write lease prevents Git mutation",
          };
        },
        agent_providers: () => {
          throw "raw ipc disconnect";
        },
      },
    });
    const adapter = createAgentCommands(fake.bridge);

    const leaseErr = await adapter
      .commitGitChanges({
        workspaceId: "ws-1",
        message: "x",
        includeUnstaged: false,
        paths: null,
      })
      .catch((error: unknown) => error);
    expect(leaseErr).toBeInstanceOf(CommandFailure);
    expect(leaseErr).toMatchObject({
      code: "git_write_lease_busy",
      errorId: "err-lease-1",
      message: "Active write lease prevents Git mutation",
    });

    const rawErr = await adapter
      .listProviders()
      .catch((error: unknown) => error);
    expect(rawErr).toBeInstanceOf(CommandFailure);
    expect(rawErr).toMatchObject({
      code: "unknown_failure",
      errorId: null,
      message: "raw ipc disconnect",
    });
  });
});
