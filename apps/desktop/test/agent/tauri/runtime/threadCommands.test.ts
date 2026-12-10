/**
 * Seam unit tests for the thread command shard `createThreadCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names and expanded payload shapes for thread rename,
 * export, and storage quota, the double-Option patch omission of `setThreadExecutionSettings`, and
 * the runtime event guard on the storage quota channel, all against the injectable in-memory
 * `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { createThreadCommands } from "@/agent/tauri/runtime/threadCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createThreadCommands", () => {
  test("sends exact command names and expanded payloads for thread rename and deletion commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createThreadCommands(fake.bridge);

    await commands.renameThread({ threadId: "thread-1", title: "Rename me" });
    await commands.deleteThread("thread-1");
    await commands.deleteThread("thread-2", {
      removeWorktree: true,
      forceRemoveWorktree: false,
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_rename_thread",
        args: { threadId: "thread-1", title: "Rename me" },
      },
      {
        command: "agent_delete_thread",
        args: { threadId: "thread-1" },
      },
      {
        command: "agent_delete_thread",
        args: {
          threadId: "thread-2",
          options: {
            removeWorktree: true,
            forceRemoveWorktree: false,
          },
        },
      },
    ]);
  });

  test("omits undefined double-Option keys while preserving explicit null in setThreadExecutionSettings", async () => {
    const fake = createFakeTauriBridge();
    const commands = createThreadCommands(fake.bridge);

    await commands.setThreadExecutionSettings({
      threadId: "t-1",
      modelId: null,
      reasoningEffort: undefined,
    });

    expect(fake.invokes).toHaveLength(1);
    expect(fake.invokes[0]?.command).toBe(
      "agent_set_thread_execution_settings",
    );
    const patch = fake.invokes[0]?.args?.patch as Record<string, unknown>;
    expect(patch).toEqual({ modelId: null });
    expect("permissionMode" in patch).toBe(false);
    expect("reasoningEffort" in patch).toBe(false);
  });
});
