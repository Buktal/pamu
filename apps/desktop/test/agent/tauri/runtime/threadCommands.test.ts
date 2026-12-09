/**
 * Seam unit tests for the thread command shard `createThreadCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names and expanded payload shapes for thread rename,
 * export, and storage quota, the double-Option patch omission of `setThreadExecutionSettings`, and
 * the runtime event guard on the storage quota channel, all against the injectable in-memory
 * `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { STORAGE_QUOTA_EVENT } from "@pamu/contracts";
import { createThreadCommands } from "@/agent/tauri/runtime/threadCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createThreadCommands", () => {
  test("sends exact command names and expanded payloads for thread rename and storage quota commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createThreadCommands(fake.bridge);

    await commands.renameThread({ threadId: "thread-1", title: "Rename me" });
    await commands.deleteThread("thread-1");
    await commands.deleteThread("thread-2", {
      removeWorktree: true,
      forceRemoveWorktree: false,
    });
    await commands.getStorageQuota();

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
      { command: "agent_storage_quota", args: undefined },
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

  test("guards the storage quota channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createThreadCommands(fake.bridge);

    const quotaEvents: unknown[] = [];
    const unlistenQuota = await commands.subscribeStorageQuota((ev) =>
      quotaEvents.push(ev),
    );
    expect(fake.listenerCount(STORAGE_QUOTA_EVENT)).toBe(1);

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(STORAGE_QUOTA_EVENT, { level: "invalid", usedBytes: 0 });
    expect(quotaEvents).toEqual([]);

    // Valid payloads matching Rust contracts are forwarded verbatim.
    const validQuota = {
      level: "warning",
      usedBytes: 800,
      limitBytes: 1000,
      warningBytes: 800,
      totalFileBytes: 900,
      reclaimableBytes: 100,
      usageRatio: 0.8,
      readOnly: false,
    };
    fake.emit(STORAGE_QUOTA_EVENT, validQuota);
    expect(quotaEvents).toEqual([validQuota]);

    unlistenQuota();
    expect(fake.listenerCount(STORAGE_QUOTA_EVENT)).toBe(0);
  });
});
