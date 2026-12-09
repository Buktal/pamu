/**
 * Seam unit tests for the native session operations command shard
 * `createSessionOpsCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names, payload shapes, and structured
 * `CommandFailure` decoding for session-operation failure codes against `FakeTauriBridge`.
 */
import { describe, expect, test } from "bun:test";
import { CommandFailure } from "@/agent/errors";
import { createSessionOpsCommands } from "@/agent/tauri/runtime/sessionOpsCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createSessionOpsCommands", () => {
  test("sends exact command names and payload shapes for all 13 session-ops commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createSessionOpsCommands(fake.bridge);

    await commands.compactThread({
      threadId: "thread-1",
      customInstructions: "Keep API decisions",
      trigger: "manual",
    });
    await commands.cancelThreadCompaction("thread-1");
    await commands.forkThread({
      sourceThreadId: "thread-1",
      upToTurnId: "turn-2",
      target: "new_worktree",
      worktreeStartHead: null,
      worktreeBranchName: "feat/alt-path",
      title: "Alt path",
    });
    await commands.listNativeSessions({
      instanceId: "claude:default",
      workspacePath: "/repo",
      cursor: "page-2",
      limit: 50,
    });
    await commands.importNativeSessions({
      instanceId: "claude:default",
      items: [
        {
          nativeSession: "sess-abc",
          workspaceId: "ws-1",
          workspacePath: "/repo",
          importAsCopy: true,
        },
      ],
    });
    await commands.listThreadSubagents("thread-1");
    await commands.getThreadSubagentDetail({
      threadId: "thread-1",
      subagentId: "sub-1",
    });
    await commands.cancelThreadSubagent({
      threadId: "thread-1",
      subagentId: "sub-1",
    });
    await commands.listThreadSessionBindings("thread-1");
    await commands.listThreadContextHandoffs("thread-1");
    await commands.getThreadContextHandoff({
      threadId: "thread-1",
      handoffId: "ho-1",
    });
    await commands.previewProviderSwitch({
      threadId: "thread-1",
      targetInstanceId: "codex:default",
      targetModelId: "gpt-5.4",
      carryContext: true,
    });
    await commands.commitProviderSwitch({
      threadId: "thread-1",
      targetInstanceId: "codex:default",
      targetModelId: "gpt-5.4",
      targetReasoningEffort: "high",
      carryContext: true,
      forceCancelSubagents: false,
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_compact_thread",
        args: {
          request: {
            threadId: "thread-1",
            customInstructions: "Keep API decisions",
            trigger: "manual",
          },
        },
      },
      {
        command: "agent_cancel_thread_compaction",
        args: { threadId: "thread-1" },
      },
      {
        command: "agent_fork_thread",
        args: {
          request: {
            sourceThreadId: "thread-1",
            upToTurnId: "turn-2",
            target: "new_worktree",
            worktreeStartHead: null,
            worktreeBranchName: "feat/alt-path",
            title: "Alt path",
          },
        },
      },
      {
        command: "agent_list_native_sessions",
        args: {
          request: {
            instanceId: "claude:default",
            workspacePath: "/repo",
            cursor: "page-2",
            limit: 50,
          },
        },
      },
      {
        command: "agent_import_native_sessions",
        args: {
          request: {
            instanceId: "claude:default",
            items: [
              {
                nativeSession: "sess-abc",
                workspaceId: "ws-1",
                workspacePath: "/repo",
                importAsCopy: true,
              },
            ],
          },
        },
      },
      {
        command: "agent_list_thread_subagents",
        args: { threadId: "thread-1" },
      },
      {
        command: "agent_get_thread_subagent_detail",
        args: { threadId: "thread-1", subagentId: "sub-1" },
      },
      {
        command: "agent_cancel_thread_subagent",
        args: { request: { threadId: "thread-1", subagentId: "sub-1" } },
      },
      {
        command: "agent_list_thread_session_bindings",
        args: { threadId: "thread-1" },
      },
      {
        command: "agent_list_thread_context_handoffs",
        args: { threadId: "thread-1" },
      },
      {
        command: "agent_get_thread_context_handoff",
        args: { threadId: "thread-1", handoffId: "ho-1" },
      },
      {
        command: "agent_preview_provider_switch",
        args: {
          request: {
            threadId: "thread-1",
            targetInstanceId: "codex:default",
            targetModelId: "gpt-5.4",
            carryContext: true,
          },
        },
      },
      {
        command: "agent_commit_provider_switch",
        args: {
          request: {
            threadId: "thread-1",
            targetInstanceId: "codex:default",
            targetModelId: "gpt-5.4",
            targetReasoningEffort: "high",
            carryContext: true,
            forceCancelSubagents: false,
          },
        },
      },
    ]);
  });

  test("decodes structured session-operation CommandFailureEnvelope rejections cleanly", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        agent_compact_thread: () => {
          throw {
            code: "compaction_empty_thread",
            errorId: "err-s22-1",
            message: "Cannot compact an empty thread",
          };
        },
        agent_fork_thread: () => {
          throw {
            code: "fork_unsupported",
            errorId: "err-s22-2",
            message: "Provider does not support session fork",
          };
        },
        agent_import_native_sessions: () => {
          throw {
            code: "native_session_external_lock_held",
            errorId: "err-s22-3",
            message: "External CLI process holds lock",
          };
        },
        agent_commit_provider_switch: () => {
          throw {
            code: "provider_switch_active_turn_blocked",
            errorId: "err-s22-4",
            message: "Active turn blocks provider switch",
          };
        },
      },
    });
    const commands = createSessionOpsCommands(fake.bridge);

    const compactErr = await commands
      .compactThread({ threadId: "t1", trigger: "manual" })
      .catch((error: unknown) => error);
    expect(compactErr).toBeInstanceOf(CommandFailure);
    expect((compactErr as CommandFailure).code).toBe("compaction_empty_thread");
    expect((compactErr as CommandFailure).errorId).toBe("err-s22-1");

    const forkErr = await commands
      .forkThread({ sourceThreadId: "t1", target: "current_root" })
      .catch((error: unknown) => error);
    expect(forkErr).toBeInstanceOf(CommandFailure);
    expect((forkErr as CommandFailure).code).toBe("fork_unsupported");
    expect((forkErr as CommandFailure).errorId).toBe("err-s22-2");

    const importErr = await commands
      .importNativeSessions({ instanceId: "claude:default", items: [] })
      .catch((error: unknown) => error);
    expect(importErr).toBeInstanceOf(CommandFailure);
    expect((importErr as CommandFailure).code).toBe(
      "native_session_external_lock_held",
    );
    expect((importErr as CommandFailure).errorId).toBe("err-s22-3");

    const switchErr = await commands
      .commitProviderSwitch({
        threadId: "t1",
        targetInstanceId: "codex:default",
        carryContext: true,
        forceCancelSubagents: false,
      })
      .catch((error: unknown) => error);
    expect(switchErr).toBeInstanceOf(CommandFailure);
    expect((switchErr as CommandFailure).code).toBe(
      "provider_switch_active_turn_blocked",
    );
    expect((switchErr as CommandFailure).errorId).toBe("err-s22-4");
  });
});
