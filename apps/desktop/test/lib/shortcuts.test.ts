/**
 * Unit tests for the global shortcut registry, platform formatting, and IME composition guard.
 */
import { describe, expect, test } from "bun:test";
import { evaluateTerminalKeyEvent } from "@/features/terminal/terminalInputHelpers";
import {
  APP_SHORTCUTS,
  createShortcutRegistry,
  formatShortcutKeys,
  getShortcutSpec,
  getTerminalBubbledShortcuts,
  isModEnterSubmit,
  matchAppShortcut,
} from "@/lib/shortcuts";

// Builds a minimal KeyboardEvent-like object for pure shortcut matching and registry dispatch tests.
function keyEvent(
  overrides: Partial<KeyboardEvent>,
): KeyboardEvent & { prevented: boolean } {
  const event = {
    key: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    ...overrides,
  };
  return event as unknown as KeyboardEvent & { prevented: boolean };
}

describe("shortcuts", () => {
  test("matches Ctrl shortcuts on Windows/Linux and Cmd shortcuts on macOS", () => {
    expect(
      matchAppShortcut(keyEvent({ key: "n", ctrlKey: true }), "windows"),
    ).toBe("new-thread");
    expect(
      matchAppShortcut(keyEvent({ key: "n", metaKey: true }), "macos"),
    ).toBe("new-thread");
    expect(
      matchAppShortcut(keyEvent({ key: "k", ctrlKey: true }), "windows"),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(keyEvent({ key: "k", metaKey: true }), "macos"),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(keyEvent({ key: "b", ctrlKey: true }), "windows"),
    ).toBe("toggle-sidebar");
    expect(
      matchAppShortcut(keyEvent({ key: "f", ctrlKey: true }), "windows"),
    ).toBe("find-in-thread");
    expect(
      matchAppShortcut(keyEvent({ key: "f", metaKey: true }), "macos"),
    ).toBe("find-in-thread");
    expect(
      matchAppShortcut(keyEvent({ key: ",", ctrlKey: true }), "linux"),
    ).toBe("open-settings");
    expect(
      matchAppShortcut(keyEvent({ key: "b", metaKey: true }), "macos"),
    ).toBe("toggle-sidebar");
    expect(
      matchAppShortcut(keyEvent({ key: "b", ctrlKey: true }), "macos"),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "M", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("cycle-permission-mode");
    expect(
      matchAppShortcut(
        keyEvent({ key: "m", metaKey: true, shiftKey: true }),
        "macos",
      ),
    ).toBe("cycle-permission-mode");
    expect(
      matchAppShortcut(keyEvent({ key: "m", ctrlKey: true }), "windows"),
    ).toBe("open-model-picker");
    expect(
      matchAppShortcut(keyEvent({ key: "m", metaKey: true }), "macos"),
    ).toBe("open-model-picker");
    expect(
      matchAppShortcut(keyEvent({ key: "t", ctrlKey: true }), "windows"),
    ).toBe("cycle-reasoning-effort");
    expect(
      matchAppShortcut(keyEvent({ key: "t", metaKey: true }), "macos"),
    ).toBe("cycle-reasoning-effort");
    expect(
      matchAppShortcut(
        keyEvent({ key: "t", ctrlKey: true, isComposing: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "m", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "b", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "e", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("toggle-side-pane");
    expect(
      matchAppShortcut(
        keyEvent({ key: "E", metaKey: true, shiftKey: true }),
        "macos",
      ),
    ).toBe("toggle-side-pane");
    expect(
      matchAppShortcut(
        keyEvent({
          key: "e",
          ctrlKey: true,
          shiftKey: true,
          isComposing: true,
        }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({
          key: "e",
          ctrlKey: true,
          shiftKey: true,
          keyCode: 229,
        }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "j", ctrlKey: true }), "windows"),
    ).toBe("toggle-terminal");
    expect(
      matchAppShortcut(keyEvent({ key: "J", metaKey: true }), "macos"),
    ).toBe("toggle-terminal");
    expect(
      matchAppShortcut(keyEvent({ key: "j", ctrlKey: true }), "macos"),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "j", ctrlKey: true, isComposing: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "j", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "s", ctrlKey: true }), "windows"),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "S", metaKey: true }), "macos"),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "s", ctrlKey: true }), "macos"),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "s", ctrlKey: true, isComposing: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "s", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBeNull();
  });

  test("ignores keyboard events during active IME composition", () => {
    expect(
      matchAppShortcut(
        keyEvent({ key: "Escape", isComposing: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "b", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({
          key: "m",
          ctrlKey: true,
          shiftKey: true,
          isComposing: true,
        }),
        "windows",
      ),
    ).toBeNull();
  });

  test("formats platform-specific shortcut labels", () => {
    expect(
      formatShortcutKeys(getShortcutSpec("new-thread"), "windows"),
    ).toEqual(["Ctrl", "N"]);
    expect(formatShortcutKeys(getShortcutSpec("new-thread"), "macos")).toEqual([
      "⌘",
      "N",
    ]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-sidebar"), "windows"),
    ).toEqual(["Ctrl", "B"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-sidebar"), "macos"),
    ).toEqual(["⌘", "B"]);
    expect(
      formatShortcutKeys(getShortcutSpec("cycle-permission-mode"), "windows"),
    ).toEqual(["Ctrl", "Shift", "M"]);
    expect(
      formatShortcutKeys(getShortcutSpec("cycle-permission-mode"), "macos"),
    ).toEqual(["⌘", "⇧", "M"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-side-pane"), "windows"),
    ).toEqual(["Ctrl", "Shift", "E"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-side-pane"), "macos"),
    ).toEqual(["⌘", "⇧", "E"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-terminal"), "windows"),
    ).toEqual(["Ctrl", "J"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-terminal"), "macos"),
    ).toEqual(["⌘", "J"]);
    expect(
      formatShortcutKeys(getShortcutSpec("close-view"), "windows"),
    ).toEqual(["Esc"]);
  });

  test("matches IME-safe Mod+Enter submit chords per platform", () => {
    expect(
      isModEnterSubmit(keyEvent({ key: "Enter", ctrlKey: true }), "windows"),
    ).toBe(true);
    expect(
      isModEnterSubmit(keyEvent({ key: "Enter", metaKey: true }), "macos"),
    ).toBe(true);
    expect(
      isModEnterSubmit(keyEvent({ key: "Enter", ctrlKey: true }), "macos"),
    ).toBe(false);
    expect(
      isModEnterSubmit(
        keyEvent({ key: "Enter", ctrlKey: true, isComposing: true }),
        "windows",
      ),
    ).toBe(false);
    expect(
      isModEnterSubmit(
        keyEvent({ key: "Enter", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBe(false);
  });

  test("dispatches scoped handlers by priority and LIFO order with fallthrough, modal gating, and idempotent disposal", () => {
    const registry = createShortcutRegistry();
    const order: string[] = [];

    const disposeGlobal = registry.register(
      "find-in-thread",
      () => {
        order.push("global");
      },
      { scope: "global", allowWhenModalOpen: true },
    );
    const disposeThreadFirst = registry.register(
      "find-in-thread",
      () => {
        order.push("thread-1");
        return false; // Decline so lower-priority or older handler can run.
      },
      { scope: "thread" },
    );
    const disposeThreadSecond = registry.register(
      "find-in-thread",
      () => {
        order.push("thread-2");
        return false; // Decline so thread-1 runs next (LIFO), then global runs.
      },
      { scope: "thread" },
    );

    // Priority + LIFO + return-false fallthrough order: thread-2 -> thread-1 -> global.
    const event = keyEvent({ key: "f", ctrlKey: true });
    expect(
      registry.dispatch(event, { platform: "windows", modalOpen: false }),
    ).toBe("find-in-thread");
    expect(event.prevented).toBe(true);
    expect(order).toEqual(["thread-2", "thread-1", "global"]);

    // When modalOpen is true, thread-scoped handlers (allowWhenModalOpen: false) are skipped.
    order.length = 0;
    const modalEvent = keyEvent({ key: "f", ctrlKey: true });
    expect(
      registry.dispatch(modalEvent, { platform: "windows", modalOpen: true }),
    ).toBe("find-in-thread");
    expect(order).toEqual(["global"]);

    // IME composition suppresses dispatch entirely.
    order.length = 0;
    const imeEvent = keyEvent({ key: "f", ctrlKey: true, isComposing: true });
    expect(
      registry.dispatch(imeEvent, { platform: "windows", modalOpen: false }),
    ).toBeNull();
    expect(imeEvent.prevented).toBe(false);
    expect(order).toEqual([]);

    // Disposing global leaves only declining handlers -> dispatch returns null without preventDefault.
    disposeGlobal();
    disposeGlobal(); // Idempotent double-dispose.
    const unhandledEvent = keyEvent({ key: "f", ctrlKey: true });
    expect(
      registry.dispatch(unhandledEvent, {
        platform: "windows",
        modalOpen: false,
      }),
    ).toBeNull();
    expect(unhandledEvent.prevented).toBe(false);

    disposeThreadFirst();
    disposeThreadSecond();
  });

  test("derives terminal-bubbled shortcuts directly from APP_SHORTCUTS metadata", () => {
    const bubbled = getTerminalBubbledShortcuts();
    const bubbledIds = [...bubbled];
    expect(bubbledIds).toEqual(
      APP_SHORTCUTS.filter((spec) => spec.bubbleFromTerminal).map(
        (spec) => spec.id,
      ),
    );
    expect(bubbled.has("toggle-terminal")).toBe(true);
    expect(bubbled.has("toggle-side-pane")).toBe(true);
    expect(bubbled.has("close-view")).toBe(false);

    // Every derived shortcut bubbles cleanly through terminalInputHelpers on both Windows and macOS.
    for (const id of bubbledIds) {
      const spec = getShortcutSpec(id);
      expect(
        evaluateTerminalKeyEvent({
          event: keyEvent({
            type: "keydown",
            key: spec.key,
            ctrlKey: spec.requiresMod,
            shiftKey: Boolean(spec.requiresShift),
          }),
          platform: "windows",
          hasSelection: false,
        }).action,
      ).toBe("bubble-app-shortcut");
      expect(
        evaluateTerminalKeyEvent({
          event: keyEvent({
            type: "keydown",
            key: spec.key,
            metaKey: spec.requiresMod,
            shiftKey: Boolean(spec.requiresShift),
          }),
          platform: "macos",
          hasSelection: false,
        }).action,
      ).toBe("bubble-app-shortcut");
    }
  });

  test("ignores defaultPrevented events and gates default global handlers when modalOpen is true", () => {
    const registry = createShortcutRegistry();
    const calls: string[] = [];

    registry.register(
      "new-thread",
      () => {
        calls.push("default-global");
      },
      { scope: "global" },
    );
    registry.register(
      "quit-app",
      () => {
        calls.push("explicit-modal-global");
      },
      { scope: "global", allowWhenModalOpen: true },
    );

    const preventedEvent = keyEvent({
      key: "n",
      ctrlKey: true,
      defaultPrevented: true,
    });
    expect(
      registry.dispatch(preventedEvent, {
        platform: "windows",
        modalOpen: false,
      }),
    ).toBeNull();
    expect(calls).toEqual([]);

    const suppressedModalEvent = keyEvent({ key: "n", ctrlKey: true });
    expect(
      registry.dispatch(suppressedModalEvent, {
        platform: "windows",
        modalOpen: true,
      }),
    ).toBeNull();
    expect(suppressedModalEvent.prevented).toBe(false);
    expect(calls).toEqual([]);

    const allowedModalEvent = keyEvent({ key: "q", ctrlKey: true });
    expect(
      registry.dispatch(allowedModalEvent, {
        platform: "windows",
        modalOpen: true,
      }),
    ).toBe("quit-app");
    expect(allowedModalEvent.prevented).toBe(true);
    expect(calls).toEqual(["explicit-modal-global"]);
  });
});
