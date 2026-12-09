/**
 * Seam unit tests for the window command shard `createWindowCommands(bridge)` of the desktop adapter.
 * Verifies that window controls, maximize tracking, and drag-drop normalization delegate to the Tauri
 * window port, plus the runtime event guard on the menu action channel, all against the injectable
 * in-memory `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { MENU_ACTION_EVENT } from "@pamu/contracts";
import { createWindowCommands } from "@/agent/tauri/host/windowCommands";
import type { WindowDragDropEvent } from "@/agent/transport";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createWindowCommands", () => {
  test("delegates window controls, maximized tracking, and drag-drop normalization to the Tauri window port", async () => {
    const fake = createFakeTauriBridge({ initialMaximized: false });
    const commands = createWindowCommands(fake.bridge);

    await commands.minimizeWindow();
    expect(await commands.toggleMaximizeWindow()).toBe(true);
    await commands.closeWindow();
    expect(fake.windowCalls).toEqual(["minimize", "toggleMaximize", "close"]);

    const states: boolean[] = [];
    const unlistenResize = await commands.subscribeWindowMaximized((value) => {
      states.push(value);
    });
    expect(states).toEqual([true]);

    fake.setMaximized(false);
    await fake.emitResize();
    expect(states).toEqual([true, false]);
    unlistenResize();
    fake.setMaximized(true);
    await fake.emitResize();
    expect(states).toEqual([true, false]);

    const drops: WindowDragDropEvent[] = [];
    const unlistenDrop = await commands.subscribeDragDrop((ev) =>
      drops.push(ev),
    );
    fake.emitDragDrop({
      payload: {
        type: "enter",
        paths: ["/repo/a.png"],
        position: { x: 10, y: 20 },
      },
    });
    fake.emitDragDrop({
      payload: { type: "over", position: { x: 15, y: 25 } },
    });
    fake.emitDragDrop({
      payload: {
        type: "drop",
        paths: ["/repo/a.png"],
        position: { x: 20, y: 30 },
      },
    });
    fake.emitDragDrop({ payload: { type: "leave" } });
    unlistenDrop();

    expect(drops).toEqual([
      { type: "enter", paths: ["/repo/a.png"], position: { x: 10, y: 20 } },
      { type: "over", paths: [], position: { x: 15, y: 25 } },
      { type: "drop", paths: ["/repo/a.png"], position: { x: 20, y: 30 } },
      { type: "leave" },
    ]);
  });

  test("guards the menu action channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createWindowCommands(fake.bridge);

    const menuEvents: unknown[] = [];
    const unlisten = await commands.subscribeMenuActions((ev) =>
      menuEvents.push(ev),
    );

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(MENU_ACTION_EVENT, "unsupported-action");
    expect(menuEvents).toEqual([]);

    // Valid payloads are delivered verbatim.
    fake.emit(MENU_ACTION_EVENT, "open-settings");
    expect(menuEvents).toEqual(["open-settings"]);

    unlisten();
    expect(fake.listenerCount(MENU_ACTION_EVENT)).toBe(0);
  });
});
