/**
 * Unit tests for the global shortcut registry, platform formatting, and IME composition guard.
 */
import { describe, expect, test } from "bun:test";
import { evaluateTerminalKeyEvent } from "@/features/terminal/terminalInputHelpers";
import {
  captureShortcutFromKeyboardEvent,
  createShortcutRegistry,
  findShortcutConflict,
  formatShortcutKeys,
  formatShortcutLabel,
  getShortcutSpec,
  getTerminalBubbledShortcuts,
  isModEnterSubmit,
  isShortcutOverridden,
  matchAppShortcut,
  resolveShortcutSpec,
  shouldBubbleShortcutFromTerminal,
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
      matchAppShortcut(keyEvent({ key: "/", ctrlKey: true }), "windows"),
    ).toBe("open-model-picker");
    expect(
      matchAppShortcut(keyEvent({ key: "/", metaKey: true }), "macos"),
    ).toBe("open-model-picker");
    expect(
      matchAppShortcut(
        keyEvent({ key: "/", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("open-model-picker");
    expect(
      matchAppShortcut(keyEvent({ key: "m", ctrlKey: true }), "windows"),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "m", metaKey: true }), "macos"),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "q", ctrlKey: true }), "windows"),
    ).toBeNull();
    expect(
      matchAppShortcut(keyEvent({ key: "q", ctrlKey: true }), "linux"),
    ).toBe("quit-app");
    expect(
      matchAppShortcut(keyEvent({ key: "q", metaKey: true }), "macos"),
    ).toBe("quit-app");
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
        keyEvent({ key: "k", ctrlKey: true, repeat: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "/", ctrlKey: true, repeat: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "=", ctrlKey: true, repeat: true }),
        "windows",
      ),
    ).toBe("zoom-in");
    expect(
      matchAppShortcut(
        keyEvent({ key: "-", metaKey: true, repeat: true }),
        "macos",
      ),
    ).toBe("zoom-out");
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
        keyEvent({ key: "t", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("reopen-closed-side-pane-tab");
    expect(
      matchAppShortcut(
        keyEvent({ key: "T", metaKey: true, shiftKey: true }),
        "macos",
      ),
    ).toBe("reopen-closed-side-pane-tab");
    expect(
      matchAppShortcut(
        keyEvent({
          key: "t",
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
      formatShortcutKeys(
        getShortcutSpec("reopen-closed-side-pane-tab"),
        "windows",
      ),
    ).toEqual(["Ctrl", "Shift", "T"]);
    expect(
      formatShortcutKeys(
        getShortcutSpec("reopen-closed-side-pane-tab"),
        "macos",
      ),
    ).toEqual(["⌘", "⇧", "T"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-terminal"), "windows"),
    ).toEqual(["Ctrl", "J"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-terminal"), "macos"),
    ).toEqual(["⌘", "J"]);
    expect(
      formatShortcutKeys(getShortcutSpec("close-view"), "windows"),
    ).toEqual(["Esc"]);
    expect(
      formatShortcutLabel(getShortcutSpec("open-model-picker"), "macos"),
    ).toBe("⌘/");
    expect(
      formatShortcutLabel(getShortcutSpec("open-model-picker"), "windows"),
    ).toBe("Ctrl+/");
    expect(formatShortcutLabel(getShortcutSpec("open-settings"), "macos")).toBe(
      "⌘,",
    );
    expect(formatShortcutLabel(getShortcutSpec("open-settings"), "linux")).toBe(
      "Ctrl+,",
    );
    expect(
      formatShortcutLabel(getShortcutSpec("cycle-permission-mode"), "macos"),
    ).toBe("⌘⇧M");
    expect(
      formatShortcutLabel(getShortcutSpec("cycle-permission-mode"), "windows"),
    ).toBe("Ctrl+Shift+M");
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

  test("gates terminal-bubbled shortcuts by platform so TTY Ctrl chords stay free on Win/Linux", () => {
    const macBubbled = getTerminalBubbledShortcuts("macos");
    expect([...macBubbled].sort()).toEqual([
      "open-settings",
      "quit-app",
      "reopen-closed-side-pane-tab",
      "toggle-side-pane",
      "toggle-sidebar",
      "toggle-terminal",
      "zoom-in",
      "zoom-out",
      "zoom-reset",
    ]);

    expect([...getTerminalBubbledShortcuts("windows")].sort()).toEqual([
      "open-settings",
      "quit-app",
      "reopen-closed-side-pane-tab",
      "toggle-side-pane",
      "zoom-in",
      "zoom-out",
      "zoom-reset",
    ]);
    expect([...getTerminalBubbledShortcuts("linux")].sort()).toEqual([
      "open-settings",
      "reopen-closed-side-pane-tab",
      "toggle-side-pane",
      "zoom-in",
      "zoom-out",
      "zoom-reset",
    ]);
    for (const platform of ["windows", "linux"] as const) {
      expect(shouldBubbleShortcutFromTerminal("toggle-sidebar", platform)).toBe(
        false,
      );
      expect(
        shouldBubbleShortcutFromTerminal("toggle-terminal", platform),
      ).toBe(false);
      expect(shouldBubbleShortcutFromTerminal("quit-app", platform)).toBe(
        platform === "windows",
      );
      expect(shouldBubbleShortcutFromTerminal("open-settings", platform)).toBe(
        true,
      );
    }

    expect(shouldBubbleShortcutFromTerminal("toggle-sidebar", "macos")).toBe(
      true,
    );
    expect(shouldBubbleShortcutFromTerminal("toggle-terminal", "macos")).toBe(
      true,
    );
    expect(shouldBubbleShortcutFromTerminal("quit-app", "macos")).toBe(true);
    expect(shouldBubbleShortcutFromTerminal("close-view", "macos")).toBe(false);

    // Every platform-safe non-TTY chord still bubbles cleanly through terminalInputHelpers.
    for (const id of getTerminalBubbledShortcuts("windows")) {
      const winSpec = resolveShortcutSpec(
        getShortcutSpec(id),
        undefined,
        "windows",
      );
      expect(
        evaluateTerminalKeyEvent({
          event: keyEvent({
            type: "keydown",
            key: winSpec.key,
            ctrlKey: winSpec.requiresMod,
            shiftKey: Boolean(winSpec.requiresShift),
          }),
          platform: "windows",
          hasSelection: false,
        }).action,
      ).toBe("bubble-app-shortcut");
      const macSpec = resolveShortcutSpec(
        getShortcutSpec(id),
        undefined,
        "macos",
      );
      expect(
        evaluateTerminalKeyEvent({
          event: keyEvent({
            type: "keydown",
            key: macSpec.key,
            metaKey: macSpec.requiresMod,
            shiftKey: Boolean(macSpec.requiresShift),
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
        platform: "linux",
        modalOpen: true,
      }),
    ).toBe("quit-app");
    expect(allowedModalEvent.prevented).toBe(true);
    expect(calls).toEqual(["explicit-modal-global"]);
  });

  test("resolves user shortcut overrides in matchAppShortcut, formatShortcutKeys, registry dispatch, and terminal bubbling", () => {
    const overrides = {
      "search-threads": {
        key: "p",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: true,
      },
      "toggle-side-pane": {
        key: "l",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
      // Locked close-view override must be ignored.
      "close-view": {
        key: "x",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
    };

    expect(
      matchAppShortcut(
        keyEvent({ key: "k", metaKey: true }),
        "macos",
        overrides,
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "p", metaKey: true, shiftKey: true }),
        "macos",
        overrides,
      ),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(keyEvent({ key: "Escape" }), "macos", overrides),
    ).toBe("close-view");
    expect(
      formatShortcutKeys(getShortcutSpec("search-threads"), "macos", overrides),
    ).toEqual(["⌘", "⇧", "P"]);
    expect(isShortcutOverridden("search-threads", overrides)).toBe(true);
    expect(isShortcutOverridden("close-view", overrides)).toBe(false);

    const registry = createShortcutRegistry();
    const hits: string[] = [];
    registry.register("search-threads", () => {
      hits.push("search");
    });
    expect(
      registry.dispatch(keyEvent({ key: "p", ctrlKey: true, shiftKey: true }), {
        platform: "windows",
        modalOpen: false,
        shortcutOverrides: overrides,
      }),
    ).toBe("search-threads");
    expect(hits).toEqual(["search"]);

    const terminalDecision = evaluateTerminalKeyEvent({
      event: keyEvent({ type: "keydown", key: "l", metaKey: true }),
      platform: "macos",
      hasSelection: false,
      shortcutOverrides: overrides,
    });
    expect(terminalDecision.action).toBe("bubble-app-shortcut");
  });

  test("validates recorded shortcuts against IME, Escape, bare keys, reserved chords, and conflicts", () => {
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "k", metaKey: true, isComposing: true }),
        "macos",
        "search-threads",
      ),
    ).toEqual({ status: "ignore" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Escape" }),
        "macos",
        "search-threads",
      ),
    ).toEqual({ status: "cancel" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Tab" }),
        "macos",
        "search-threads",
      ),
    ).toEqual({ status: "cancel", preserveDefault: true });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Tab", shiftKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({ status: "cancel", preserveDefault: true });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Tab", ctrlKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "Tab",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Tab", ctrlKey: true, shiftKey: true }),
        "linux",
        "search-threads",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "Tab",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: true,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Tab", altKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({ status: "error", reason: "missing-modifier" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "Tab", ctrlKey: true }),
        "macos",
        "search-threads",
      ),
    ).toEqual({ status: "error", reason: "missing-modifier" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "a" }),
        "macos",
        "search-threads",
      ),
    ).toEqual({ status: "error", reason: "missing-modifier" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "q", metaKey: true }),
        "macos",
        "search-threads",
      ),
    ).toEqual({ status: "error", reason: "reserved" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "F4", altKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({ status: "error", reason: "reserved" });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "P", ctrlKey: true, shiftKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "p",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: true,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "ArrowUp", metaKey: true, altKey: true }),
        "macos",
        "previous-thread",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "ArrowUp",
        requiresMod: true,
        requiresAlt: true,
        requiresShift: false,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "ArrowUp", altKey: true }),
        "windows",
        "previous-thread",
      ),
    ).toEqual({ status: "error", reason: "missing-modifier" });

    // Spacebar normalizes `" "` (and macOS Option+Space NBSP) to canonical `"Space"` for capture, matching, and labels.
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: " ", code: "Space", ctrlKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "Space",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "\u00a0", code: "Space", metaKey: true, altKey: true }),
        "macos",
        "search-threads",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "Space",
        requiresMod: true,
        requiresAlt: true,
        requiresShift: false,
      },
    });
    const spaceOverride = {
      "search-threads": {
        key: "Space",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
    };
    expect(
      matchAppShortcut(
        keyEvent({ key: " ", ctrlKey: true }),
        "windows",
        spaceOverride,
      ),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(
        keyEvent({ key: " ", metaKey: true }),
        "macos",
        spaceOverride,
      ),
    ).toBe("search-threads");
    expect(
      formatShortcutKeys(
        getShortcutSpec("search-threads"),
        "windows",
        spaceOverride,
      ),
    ).toEqual(["Ctrl", "Space"]);
    expect(
      formatShortcutLabel(
        getShortcutSpec("search-threads"),
        "macos",
        spaceOverride,
      ),
    ).toBe("⌘Space");

    expect(
      findShortcutConflict(
        "search-threads",
        {
          key: "b",
          requiresMod: true,
          requiresAlt: false,
          requiresShift: false,
        },
        "macos",
        {},
      ),
    ).toBe("toggle-sidebar");
    expect(
      findShortcutConflict(
        "search-threads",
        {
          key: "ArrowUp",
          requiresMod: true,
          requiresAlt: true,
          requiresShift: false,
        },
        "macos",
        {},
      ),
    ).toBe("previous-thread");
    expect(
      findShortcutConflict(
        "search-threads",
        {
          key: "p",
          requiresMod: true,
          requiresAlt: false,
          requiresShift: true,
        },
        "macos",
        {},
      ),
    ).toBeNull();
  });

  test("matches Alt-modified thread shortcuts, bracket history shortcuts, and formats macOS/non-macOS keycaps", () => {
    // Alt-modified shortcuts match only when Alt is pressed alongside Mod.
    expect(
      matchAppShortcut(
        keyEvent({ key: "ArrowUp", metaKey: true, altKey: true }),
        "macos",
      ),
    ).toBe("previous-thread");
    expect(
      matchAppShortcut(
        keyEvent({ key: "ArrowDown", ctrlKey: true, altKey: true }),
        "windows",
      ),
    ).toBe("next-thread");
    expect(
      matchAppShortcut(keyEvent({ key: "ArrowUp", metaKey: true }), "macos"),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "ArrowDown", ctrlKey: true }),
        "windows",
      ),
    ).toBeNull();

    // Non-Alt shortcuts must still reject events with Alt pressed.
    expect(
      matchAppShortcut(
        keyEvent({ key: "n", ctrlKey: true, altKey: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "=", ctrlKey: true, altKey: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "/", metaKey: true, altKey: true }),
        "macos",
      ),
    ).toBeNull();

    // Mod+[ and Mod+] match history navigation and do not bubble out of terminals.
    expect(
      matchAppShortcut(keyEvent({ key: "[", metaKey: true }), "macos"),
    ).toBe("navigate-thread-back");
    expect(
      matchAppShortcut(keyEvent({ key: "]", ctrlKey: true }), "linux"),
    ).toBe("navigate-thread-forward");
    expect(
      shouldBubbleShortcutFromTerminal("navigate-thread-back", "windows"),
    ).toBe(false);
    expect(
      shouldBubbleShortcutFromTerminal("navigate-thread-back", "linux"),
    ).toBe(false);
    expect(
      shouldBubbleShortcutFromTerminal("navigate-thread-forward", "macos"),
    ).toBe(false);

    // Keycap and label formatting for Alt + arrow keys on macOS and Windows/Linux.
    expect(
      formatShortcutKeys(getShortcutSpec("previous-thread"), "macos"),
    ).toEqual(["⌘", "⌥", "↑"]);
    expect(
      formatShortcutKeys(getShortcutSpec("previous-thread"), "windows"),
    ).toEqual(["Ctrl", "Alt", "↑"]);
    expect(formatShortcutLabel(getShortcutSpec("next-thread"), "macos")).toBe(
      "⌘⌥↓",
    );
    expect(formatShortcutLabel(getShortcutSpec("next-thread"), "linux")).toBe(
      "Ctrl+Alt+↓",
    );
    expect(
      formatShortcutLabel(getShortcutSpec("navigate-thread-back"), "macos"),
    ).toBe("⌘[");
    expect(
      formatShortcutLabel(
        getShortcutSpec("navigate-thread-forward"),
        "windows",
      ),
    ).toBe("Ctrl+]");

    // Non-Alt candidate does not conflict with an Alt-default shortcut, and overriding clears requiresAlt.
    expect(
      findShortcutConflict(
        "search-threads",
        {
          key: "ArrowUp",
          requiresMod: true,
          requiresAlt: false,
          requiresShift: false,
        },
        "macos",
        {},
      ),
    ).toBeNull();
    const altOverride = {
      "previous-thread": {
        key: "ArrowUp",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
    };
    expect(isShortcutOverridden("previous-thread", altOverride)).toBe(true);
    expect(
      matchAppShortcut(
        keyEvent({ key: "ArrowUp", metaKey: true }),
        "macos",
        altOverride,
      ),
    ).toBe("previous-thread");
    expect(
      matchAppShortcut(
        keyEvent({ key: "ArrowUp", metaKey: true, altKey: true }),
        "macos",
        altOverride,
      ),
    ).toBeNull();
  });

  test("skips handlers owned by containers inside an inert ancestor so full-view side pane Escape never kills hidden main thread", () => {
    const registry = createShortcutRegistry();
    const calls: string[] = [];

    let inertActive = true;
    const containerEl = {
      closest(selector: string) {
        return selector.includes("inert") && inertActive ? containerEl : null;
      },
    } as unknown as Element;

    registry.register(
      "close-view",
      () => {
        calls.push("hidden-main-thread-stop");
        return true;
      },
      {
        scope: "thread",
        containerRef: { current: containerEl },
      },
    );
    registry.register(
      "close-view",
      () => {
        calls.push("global-fallback");
        return true;
      },
      { scope: "global" },
    );

    const hiddenEvent = keyEvent({ key: "Escape" });
    expect(
      registry.dispatch(hiddenEvent, { platform: "windows", modalOpen: false }),
    ).toBe("close-view");
    expect(calls).toEqual(["global-fallback"]);

    // Once the container is no longer inert, the thread-scoped handler runs first again.
    calls.length = 0;
    inertActive = false;
    const activeEvent = keyEvent({ key: "Escape" });
    expect(
      registry.dispatch(activeEvent, { platform: "windows", modalOpen: false }),
    ).toBe("close-view");
    expect(calls).toEqual(["hidden-main-thread-stop"]);
  });

  test("uses physical event.code fallback to capture and match macOS Cmd+Option+<letter> and dead-key chords", () => {
    const capturedK = captureShortcutFromKeyboardEvent(
      keyEvent({ key: "˚", code: "KeyK", metaKey: true, altKey: true }),
      "macos",
      "search-threads",
    );
    expect(capturedK).toEqual({
      status: "captured",
      binding: {
        key: "k",
        requiresMod: true,
        requiresAlt: true,
        requiresShift: false,
      },
    });

    const capturedDeadN = captureShortcutFromKeyboardEvent(
      keyEvent({ key: "Dead", code: "KeyN", metaKey: true, altKey: true }),
      "macos",
      "new-thread",
    );
    expect(capturedDeadN).toEqual({
      status: "captured",
      binding: {
        key: "n",
        requiresMod: true,
        requiresAlt: true,
        requiresShift: false,
      },
    });

    const overrides = {
      "search-threads": {
        key: "k",
        requiresMod: true,
        requiresAlt: true,
        requiresShift: false,
      },
      "new-thread": {
        key: "n",
        requiresMod: true,
        requiresAlt: true,
        requiresShift: false,
      },
    };
    expect(
      matchAppShortcut(
        keyEvent({ key: "˚", code: "KeyK", metaKey: true, altKey: true }),
        "macos",
        overrides,
      ),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(
        keyEvent({ key: "Dead", code: "KeyN", metaKey: true, altKey: true }),
        "macos",
        overrides,
      ),
    ).toBe("new-thread");
  });

  test("reserves Mod+C/V/X/A/Z/W while preserving F1-F12 (except Alt+F4)", () => {
    for (const key of ["c", "v", "x", "a", "z", "w"]) {
      expect(
        captureShortcutFromKeyboardEvent(
          keyEvent({ key, metaKey: true }),
          "macos",
          "search-threads",
        ),
      ).toEqual({ status: "error", reason: "reserved" });
      expect(
        captureShortcutFromKeyboardEvent(
          keyEvent({ key, ctrlKey: true }),
          "windows",
          "quit-app",
        ),
      ).toEqual({ status: "error", reason: "reserved" });
    }
    // Mod+Shift+C remains bindable and standalone F1-F12 remain supported.
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "C", ctrlKey: true, shiftKey: true }),
        "windows",
        "search-threads",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "c",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: true,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "F12" }),
        "windows",
        "toggle-terminal",
      ),
    ).toEqual({
      status: "captured",
      binding: {
        key: "F12",
        requiresMod: false,
        requiresAlt: false,
        requiresShift: false,
      },
    });
    expect(
      captureShortcutFromKeyboardEvent(
        keyEvent({ key: "F4", altKey: true }),
        "windows",
        "toggle-terminal",
      ),
    ).toEqual({ status: "error", reason: "reserved" });
  });

  test("determines terminal bubbling by effective resolved chord instead of static shortcut ID", () => {
    // Rebinding toggle-sidebar on Windows/Linux to Ctrl+Shift+B makes it safe to bubble from TTY.
    const safeOverrides = {
      "toggle-sidebar": {
        key: "b",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: true,
      },
    };
    expect(
      shouldBubbleShortcutFromTerminal(
        "toggle-sidebar",
        "windows",
        safeOverrides,
      ),
    ).toBe(true);
    expect(
      getTerminalBubbledShortcuts("linux", safeOverrides).has("toggle-sidebar"),
    ).toBe(true);

    // Rebinding toggle-side-pane on Windows/Linux to Ctrl+L or F12 stops bubbling to protect TTY apps.
    const ttyConflictOverrides = {
      "toggle-side-pane": {
        key: "l",
        requiresMod: true,
        requiresAlt: false,
        requiresShift: false,
      },
      "open-settings": {
        key: "F12",
        requiresMod: false,
        requiresAlt: false,
        requiresShift: false,
      },
    };
    expect(
      shouldBubbleShortcutFromTerminal(
        "toggle-side-pane",
        "linux",
        ttyConflictOverrides,
      ),
    ).toBe(false);
    expect(
      shouldBubbleShortcutFromTerminal(
        "open-settings",
        "windows",
        ttyConflictOverrides,
      ),
    ).toBe(false);
    expect(
      getTerminalBubbledShortcuts("windows", ttyConflictOverrides).has(
        "toggle-side-pane",
      ),
    ).toBe(false);
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({
          type: "keydown",
          key: "b",
          ctrlKey: true,
          shiftKey: true,
        }),
        platform: "windows",
        hasSelection: false,
        shortcutOverrides: safeOverrides,
      }).action,
    ).toBe("bubble-app-shortcut");
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ type: "keydown", key: "l", ctrlKey: true }),
        platform: "linux",
        hasSelection: false,
        shortcutOverrides: ttyConflictOverrides,
      }).action,
    ).toBe("none");
  });

  test("exposes Windows explicit Ctrl+Shift+Q quit-app shortcut while leaving Ctrl+Q unassigned", () => {
    expect(
      matchAppShortcut(keyEvent({ key: "q", ctrlKey: true }), "windows"),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "Q", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("quit-app");
    expect(formatShortcutKeys(getShortcutSpec("quit-app"), "windows")).toEqual([
      "Ctrl",
      "Shift",
      "Q",
    ]);
    expect(formatShortcutLabel(getShortcutSpec("quit-app"), "windows")).toBe(
      "Ctrl+Shift+Q",
    );
    expect(shouldBubbleShortcutFromTerminal("quit-app", "windows")).toBe(true);
    expect(shouldBubbleShortcutFromTerminal("quit-app", "linux")).toBe(false);
    expect(
      findShortcutConflict(
        "search-threads",
        {
          key: "q",
          requiresMod: true,
          requiresAlt: false,
          requiresShift: true,
        },
        "windows",
        {},
      ),
    ).toBe("quit-app");
  });
});
