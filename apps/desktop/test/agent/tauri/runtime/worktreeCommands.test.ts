/**
 * Seam unit tests for the managed worktree command shard `createWorktreeCommands(bridge)` of the
 * desktop adapter. Verifies exact `agent_*` Rust IPC command names, request/argument payloads, and
 * the runtime event guard on `pamu://worktree-creation-progress` against the injectable in-memory
 * `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import {
  WORKTREE_CREATION_PROGRESS_EVENT,
  type WorktreeCreationProgressEvent,
} from "@pamu/contracts";
import { createWorktreeCommands } from "@/agent/tauri/runtime/worktreeCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createWorktreeCommands", () => {
  test("sends exact command names and payload shapes for all managed worktree commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createWorktreeCommands(fake.bridge);

    await commands.listManagedWorktrees("ws-1");
    await commands.listWorktreeStartRefs("ws-1");
    await commands.createManagedWorktree({
      workspaceId: "ws-1",
      operationId: "op-1",
      startRef: "main",
      branchName: "feat/isolated",
    });
    await commands.cancelWorktreeCreation("op-1");
    await commands.listWorktreeCreations();
    await commands.listWorktreeCreations("ws-1");
    await commands.removeManagedWorktree({
      workspaceId: "ws-1",
      worktreePath: "/wt/12345678/repo",
      force: true,
    });
    await commands.pruneManagedWorktrees("ws-1");
    await commands.rebuildThreadWorktree("thread-1");

    expect(fake.invokes).toEqual([
      {
        command: "agent_list_managed_worktrees",
        args: { workspaceId: "ws-1" },
      },
      {
        command: "agent_list_worktree_start_refs",
        args: { workspaceId: "ws-1" },
      },
      {
        command: "agent_create_managed_worktree",
        args: {
          request: {
            workspaceId: "ws-1",
            operationId: "op-1",
            startRef: "main",
            branchName: "feat/isolated",
          },
        },
      },
      {
        command: "agent_cancel_worktree_creation",
        args: { operationId: "op-1" },
      },
      {
        command: "agent_list_worktree_creations",
        args: { workspaceId: null },
      },
      {
        command: "agent_list_worktree_creations",
        args: { workspaceId: "ws-1" },
      },
      {
        command: "agent_remove_managed_worktree",
        args: {
          request: {
            workspaceId: "ws-1",
            worktreePath: "/wt/12345678/repo",
            force: true,
          },
        },
      },
      {
        command: "agent_prune_managed_worktrees",
        args: { workspaceId: "ws-1" },
      },
      {
        command: "agent_rebuild_thread_worktree",
        args: { threadId: "thread-1" },
      },
    ]);
  });

  test("guards the worktree creation progress channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createWorktreeCommands(fake.bridge);

    const events: WorktreeCreationProgressEvent[] = [];
    const unlisten = await commands.onWorktreeCreationProgress((event) => {
      events.push(event);
    });
    expect(fake.listenerCount(WORKTREE_CREATION_PROGRESS_EVENT)).toBe(1);

    // Malformed payloads (missing record, invalid phase, invalid failureCode) are dropped safely.
    fake.emit(WORKTREE_CREATION_PROGRESS_EVENT, null);
    fake.emit(WORKTREE_CREATION_PROGRESS_EVENT, { record: { phase: "bogus" } });
    fake.emit(WORKTREE_CREATION_PROGRESS_EVENT, {
      record: {
        operationId: "op-1",
        workspaceId: "ws-1",
        phase: "failed",
        startRef: "main",
        branchName: "pamu/12345678",
        worktreePath: null,
        executionPath: null,
        output: "",
        failureCode: "not_a_real_code",
        errorDetail: "bad",
        startedAt: 1,
        updatedAt: 2,
      },
    });
    expect(events).toEqual([]);

    const validEvent: WorktreeCreationProgressEvent = {
      record: {
        operationId: "op-1",
        workspaceId: "ws-1",
        phase: "creating",
        startRef: "main",
        branchName: "pamu/12345678",
        worktreePath: "/wt/12345678/repo",
        executionPath: "/wt/12345678/repo",
        output: "Preparing worktree...",
        failureCode: null,
        errorDetail: null,
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_500,
      },
    };
    fake.emit(WORKTREE_CREATION_PROGRESS_EVENT, validEvent);
    expect(events).toEqual([validEvent]);

    unlisten();
    expect(fake.listenerCount(WORKTREE_CREATION_PROGRESS_EVENT)).toBe(0);
  });
});
