/**
 * Unit tests for the single Tauri desktop adapter assembled by `createTauriDesktopAdapter`.
 * Verifies that one adapter instance bound to one bridge routes both the Runtime and the host
 * command families, forwards adapter options to the Runtime shard, and detects the desktop host
 * through the injected bridge.
 */
import { describe, expect, test } from "bun:test";
import type { TerminalStreamEvent } from "@pamu/contracts";
import { isDesktopHost, type TauriChannel } from "@/agent/tauri/bridge";
import { createTauriDesktopAdapter } from "@/agent/tauri/desktopAdapter";
import {
  createFakeTauriBridge,
  createManualAckTimers,
} from "../../support/fakeTauriBridge";

describe("createTauriDesktopAdapter", () => {
  test("routes Runtime and host command families through one adapter instance bound to one bridge", async () => {
    const fake = createFakeTauriBridge();
    const adapter = createTauriDesktopAdapter(fake.bridge);

    await adapter.listWorkspaces();
    await adapter.getHostInfo();

    expect(fake.invokes).toEqual([
      { command: "agent_workspaces", args: undefined },
      { command: "shell_host_info", args: undefined },
    ]);
  });

  test("forwards adapter options to the Runtime command shard", async () => {
    const timers = createManualAckTimers();
    const channelRef: { current: TauriChannel<TerminalStreamEvent> | null } = {
      current: null,
    };
    const fake = createFakeTauriBridge({
      handlers: {
        agent_terminal_attach: (args) => {
          channelRef.current =
            args?.events as TauriChannel<TerminalStreamEvent>;
        },
      },
    });
    const adapter = createTauriDesktopAdapter(fake.bridge, {
      ackTimers: timers.driver,
    });

    const handle = await adapter.attachTerminal("term-1", () => {});
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-1",
      seq: 1,
      data: "ls",
    });
    // The injected driver owns the deferred ack, so it is only sent once the test flushes it.
    expect(fake.invokes).toHaveLength(1);
    timers.fireAll();
    expect(fake.invokes[1]).toEqual({
      command: "agent_terminal_ack",
      args: { subscriptionId: "sub-1", ackedBytes: 2 },
    });
    await handle.detach();
  });

  test("detects the desktop host through the injected bridge", () => {
    expect(isDesktopHost(createFakeTauriBridge({ isTauri: true }).bridge)).toBe(
      true,
    );
    expect(
      isDesktopHost(createFakeTauriBridge({ isTauri: false }).bridge),
    ).toBe(false);
  });
});
