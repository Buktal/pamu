/**
 * Seam unit tests for the workspace checkpoint command shard `createCheckpointCommands(bridge)`
 * of the desktop adapter. Verifies exact `agent_*` Rust IPC command names, payload shapes,
 * and structured `CommandFailure` decoding for checkpoint failure codes against `FakeTauriBridge`.
 */
import { describe, expect, test } from "bun:test";
import { CommandFailure } from "@/agent/errors";
import { createCheckpointCommands } from "@/agent/tauri/runtime/checkpointCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createCheckpointCommands", () => {
  test("sends exact command names and payload shapes for all 5 checkpoint commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createCheckpointCommands(fake.bridge);

    await commands.getCheckpointDiff({
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "turn",
      scope: "turn",
      path: "src/app.ts",
    });
    await commands.previewCheckpointRestore({
      threadId: "thread-1",
      turnId: "turn-1",
      scope: "cumulative",
      unsavedPaths: ["src/dirty.ts"],
    });
    await commands.restoreCheckpoint({
      threadId: "thread-1",
      turnId: "turn-1",
      scope: "turn",
      selectedPaths: ["src/app.ts"],
      allowOverwriteConflicts: false,
      unsavedPaths: [],
    });
    await commands.rollbackInterruptedRestore({
      threadId: "thread-1",
      txId: "tx-1",
    });
    await commands.dismissInterruptedRestore({
      threadId: "thread-1",
      txId: "tx-1",
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_get_checkpoint_diff",
        args: {
          request: {
            threadId: "thread-1",
            turnId: "turn-1",
            mode: "turn",
            scope: "turn",
            path: "src/app.ts",
          },
        },
      },
      {
        command: "agent_preview_checkpoint_restore",
        args: {
          request: {
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "cumulative",
            unsavedPaths: ["src/dirty.ts"],
          },
        },
      },
      {
        command: "agent_restore_checkpoint",
        args: {
          request: {
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "turn",
            selectedPaths: ["src/app.ts"],
            allowOverwriteConflicts: false,
            unsavedPaths: [],
          },
        },
      },
      {
        command: "agent_rollback_interrupted_restore",
        args: {
          threadId: "thread-1",
          txId: "tx-1",
        },
      },
      {
        command: "agent_dismiss_interrupted_restore",
        args: {
          threadId: "thread-1",
          txId: "tx-1",
        },
      },
    ]);
  });

  test("decodes structured checkpoint CommandFailureEnvelope rejections cleanly", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        agent_restore_checkpoint: () => {
          throw {
            code: "checkpoint_conflict_confirmation_required",
            errorId: "err-cp-1",
            message: "所选文件包含外部修改或未保存缓冲，需要显式确认覆盖",
          };
        },
        agent_rollback_interrupted_restore: () => {
          throw {
            code: "checkpoint_interrupted_restore_missing",
            errorId: "err-cp-2",
            message: "中断恢复事务不存在或快照已失效",
          };
        },
      },
    });
    const commands = createCheckpointCommands(fake.bridge);

    let conflictErr: unknown;
    try {
      await commands.restoreCheckpoint({
        threadId: "thread-1",
        turnId: "turn-1",
        scope: "turn",
        selectedPaths: ["src/app.ts"],
        allowOverwriteConflicts: false,
        unsavedPaths: [],
      });
    } catch (error) {
      conflictErr = error;
    }
    expect(conflictErr).toBeInstanceOf(CommandFailure);
    expect((conflictErr as CommandFailure).code).toBe(
      "checkpoint_conflict_confirmation_required",
    );
    expect((conflictErr as CommandFailure).errorId).toBe("err-cp-1");

    let missingErr: unknown;
    try {
      await commands.rollbackInterruptedRestore({
        threadId: "thread-1",
        txId: "tx-missing",
      });
    } catch (error) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(CommandFailure);
    expect((missingErr as CommandFailure).code).toBe(
      "checkpoint_interrupted_restore_missing",
    );
    expect((missingErr as CommandFailure).errorId).toBe("err-cp-2");
  });
});
