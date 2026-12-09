/**
 * Seam unit tests for the terminal command shard `createTerminalCommands(bridge, options)` of the desktop adapter.
 * Verifies exact `agent_terminal_*` Rust IPC command names and packed vs expanded payload shapes for
 * session creation and listing, and the streamed attachment Channel of `attachTerminal` with UTF-8
 * credit ack batching, resync reset, and idempotent detach, all against the injectable in-memory
 * `TauriBridge` with manual ack timers and without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import type { TerminalSnapshot, TerminalStreamEvent } from "@pamu/contracts";
import type { TauriChannel } from "@/agent/tauri/bridge";
import { TERMINAL_ACK_BATCH_BYTES } from "@/agent/tauri/runtime/terminalAckBatcher";
import { createTerminalCommands } from "@/agent/tauri/runtime/terminalCommands";
import {
  createFakeTauriBridge,
  createManualAckTimers,
} from "../../../support/fakeTauriBridge";

describe("createTerminalCommands", () => {
  test("sends exact command names and packed vs expanded argument shapes for terminal creation and listing", async () => {
    const fake = createFakeTauriBridge();
    const commands = createTerminalCommands(fake.bridge);

    await commands.createTerminal({
      workspaceId: "ws-1",
      cwd: null,
      shell: null,
      label: "main",
      cols: 100,
      rows: 30,
    });
    await commands.listTerminals();
    await commands.listTerminals("ws-1", "/wt/a1b2c3d4/pamu");
    await commands.writeTerminal({ terminalId: "term-1", data: "ls\n" });

    expect(fake.invokes).toEqual([
      {
        command: "agent_terminal_create",
        args: {
          input: {
            workspaceId: "ws-1",
            cwd: null,
            shell: null,
            label: "main",
            cols: 100,
            rows: 30,
          },
        },
      },
      {
        command: "agent_terminal_list",
        args: { workspaceId: null, worktreePath: null },
      },
      {
        command: "agent_terminal_list",
        args: { workspaceId: "ws-1", worktreePath: "/wt/a1b2c3d4/pamu" },
      },
      {
        command: "agent_terminal_write",
        args: { terminalId: "term-1", data: "ls\n" },
      },
    ]);
  });

  test("wires attachTerminal Channel with UTF-8 credit acks, resync reset, and idempotent detach", async () => {
    const timers = createManualAckTimers();
    const channelRef: { current: TauriChannel<TerminalStreamEvent> | null } = {
      current: null,
    };
    const initialSnapshot: TerminalSnapshot = {
      session: {
        terminalId: "term-7",
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "/repo/pamu",
        cwd: "/repo/pamu",
        shell: "/bin/zsh",
        label: "pamu",
        status: "running",
        pid: 99,
        exitCode: null,
        exitSignal: null,
        cols: 80,
        rows: 24,
        error: null,
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      scrollback: "ready\r\n",
      truncated: false,
      seq: 1,
    };

    const fake = createFakeTauriBridge({
      handlers: {
        agent_terminal_attach: (args) => {
          channelRef.current =
            args?.events as TauriChannel<TerminalStreamEvent>;
          return initialSnapshot;
        },
      },
    });
    const commands = createTerminalCommands(fake.bridge, {
      ackTimers: timers.driver,
    });

    const events: TerminalStreamEvent[] = [];
    const handle = await commands.attachTerminal("term-7", (event) => {
      events.push(event);
    });

    expect(handle.subscriptionId).toBe("sub-1");
    expect(handle.snapshot).toEqual(initialSnapshot);
    expect(fake.invokes[0]?.command).toBe("agent_terminal_attach");
    expect(fake.invokes[0]?.args?.terminalId).toBe("term-7");
    expect(fake.invokes[0]?.args?.subscriptionId).toBe("sub-1");

    // Multi-byte UTF-8 ("你好" = 6 bytes) is accounted in UTF-8 bytes and flushed when the timer fires.
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-7",
      seq: 2,
      data: "你好",
    });
    expect(events).toHaveLength(1);
    expect(timers.pendingCount).toBe(1);

    timers.fireAll();
    expect(fake.invokes[1]).toEqual({
      command: "agent_terminal_ack",
      args: { subscriptionId: "sub-1", ackedBytes: 6 },
    });

    // Crossing the 32 KiB threshold flushes immediately without waiting for the timer.
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-7",
      seq: 3,
      data: "a".repeat(TERMINAL_ACK_BATCH_BYTES),
    });
    expect(fake.invokes[2]).toEqual({
      command: "agent_terminal_ack",
      args: { subscriptionId: "sub-1", ackedBytes: TERMINAL_ACK_BATCH_BYTES },
    });

    // Resync resets any pending small output bytes without sending a stale ack.
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-7",
      seq: 4,
      data: "pending",
    });
    channelRef.current?.onmessage({
      type: "resyncRequired",
      terminalId: "term-7",
      seq: 5,
      droppedBytes: 1024,
    });
    timers.fireAll();
    expect(
      fake.invokes.filter((entry) => entry.command === "agent_terminal_ack"),
    ).toHaveLength(2);

    await handle.detach();
    await handle.detach();
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-7",
      seq: 6,
      data: "after-detach",
    });
    expect(events).toHaveLength(4);
    expect(
      fake.invokes.filter((entry) => entry.command === "agent_terminal_detach"),
    ).toEqual([
      {
        command: "agent_terminal_detach",
        args: { terminalId: "term-7", subscriptionId: "sub-1" },
      },
    ]);
  });

  test("disposes pending ack timers and ignores late frames when agent_terminal_attach rejects", async () => {
    const timers = createManualAckTimers();
    const channelRef: { current: TauriChannel<TerminalStreamEvent> | null } = {
      current: null,
    };
    const fake = createFakeTauriBridge({
      handlers: {
        agent_terminal_attach: (args) => {
          channelRef.current =
            args?.events as TauriChannel<TerminalStreamEvent>;
          channelRef.current.onmessage({
            type: "output",
            terminalId: "term-9",
            seq: 1,
            data: "early-frame",
          });
          throw {
            code: "terminal_not_found",
            errorId: "PAMU_TERM_404",
            message: "终端会话不存在",
          };
        },
      },
    });
    const commands = createTerminalCommands(fake.bridge, {
      ackTimers: timers.driver,
    });

    const events: TerminalStreamEvent[] = [];
    await expect(
      commands.attachTerminal("term-9", (event) => {
        events.push(event);
      }),
    ).rejects.toMatchObject({ code: "terminal_not_found" });

    expect(timers.pendingCount).toBe(0);
    timers.fireAll();
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-9",
      seq: 2,
      data: "late-frame",
    });
    expect(events).toHaveLength(1);
    expect(
      fake.invokes.filter((entry) => entry.command === "agent_terminal_ack"),
    ).toHaveLength(0);
  });
});
