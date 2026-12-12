/**
 * Unit tests for the single Tauri desktop adapter assembled by `createTauriDesktopAdapter`.
 * Verifies that one adapter instance bound to one bridge routes both the Runtime and the host
 * command families and detects the desktop host through the injected bridge.
 */
import { describe, expect, test } from "bun:test";
import type { TerminalStreamEvent } from "@pamu/contracts";
import { isDesktopHost, type TauriChannel } from "@/agent/tauri/bridge";
import { createTauriDesktopAdapter } from "@/agent/tauri/desktopAdapter";
import { createFakeTauriBridge } from "../../support/fakeTauriBridge";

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

  test("streams terminal events directly over the bridge channel without credit acks", async () => {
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
    const adapter = createTauriDesktopAdapter(fake.bridge);

    const received: TerminalStreamEvent[] = [];
    const handle = await adapter.attachTerminal("term-1", (event) => {
      received.push(event);
    });
    channelRef.current?.onmessage({
      type: "output",
      terminalId: "term-1",
      seq: 1,
      data: "ls",
    });
    expect(received).toHaveLength(1);
    expect(fake.invokes).toHaveLength(1);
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
