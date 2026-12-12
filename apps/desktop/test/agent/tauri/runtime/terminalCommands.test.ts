/**
 * Seam unit tests for the terminal command shard `createTerminalCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_terminal_*` Rust IPC command names, payload shapes, direct Channel event forwarding,
 * idempotent detach, and zero legacy credit-ack IPC calls.
 */
import { describe, expect, test } from "bun:test";
import type { TerminalSnapshot, TerminalStreamEvent } from "@pamu/contracts";
import type { TauriChannel } from "@/agent/tauri/bridge";
import { createTerminalCommands } from "@/agent/tauri/runtime/terminalCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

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

  test("wires attachTerminal Channel directly without credit acks and detaches idempotently", async () => {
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
    const commands = createTerminalCommands(fake.bridge);

    const events: TerminalStreamEvent[] = [];
    const handle = await commands.attachTerminal("term-7", (event) => {
      events.push(event);
    });

    expect(handle.subscriptionId).toBe("sub-1");
    expect(handle.snapshot).toEqual(initialSnapshot);
    expect(fake.invokes).toHaveLength(1);
    expect(fake.invokes[0]?.command).toBe("agent_terminal_attach");
    expect(fake.invokes[0]?.args?.terminalId).toBe("term-7");
    expect(fake.invokes[0]?.args?.subscriptionId).toBe("sub-1");

    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-7",
      seq: 2,
      data: "你好",
    });
    channelRef.current?.onmessage({
      type: "resyncRequired",
      terminalId: "term-7",
      seq: 3,
      droppedBytes: 1024,
    });
    expect(events).toHaveLength(2);
    // No credit-ack IPC calls are emitted after output or resync frames.
    expect(fake.invokes).toHaveLength(1);

    await handle.detach();
    await handle.detach();
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-7",
      seq: 4,
      data: "after-detach",
    });
    expect(events).toHaveLength(2);
    expect(
      fake.invokes.filter((entry) => entry.command === "agent_terminal_detach"),
    ).toEqual([
      {
        command: "agent_terminal_detach",
        args: { terminalId: "term-7", subscriptionId: "sub-1" },
      },
    ]);
  });

  test("ignores late frames when agent_terminal_attach rejects", async () => {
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
    const commands = createTerminalCommands(fake.bridge);

    const events: TerminalStreamEvent[] = [];
    await expect(
      commands.attachTerminal("term-9", (event) => {
        events.push(event);
      }),
    ).rejects.toMatchObject({ code: "terminal_not_found" });

    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-9",
      seq: 2,
      data: "late-frame",
    });
    expect(events).toHaveLength(1);
    expect(fake.invokes).toHaveLength(1);
  });
});
