/**
 * Verifies `TerminalViewportController` contracts: snapshot replay `onData` suppression,
 * slow-consumer `resyncRequired` re-attachment, drag resize throttling/dedup/flush/serialization,
 * exited scrollback preservation, clipboard/Ctrl+C/Ctrl+V key policies, and controlled link opening.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  TERMINAL_MAX_WRITE_BYTES,
  type TerminalSessionInfo,
  type TerminalSnapshot,
  type TerminalStreamEvent,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import type { TerminalAttachmentHandle } from "@/agent/transport";
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  sliceTerminalInputChunks,
} from "@/features/terminal/terminalInputHelpers";
import {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
  TERMINAL_RESIZE_THROTTLE_MS,
  type TerminalConnectionState,
  type TerminalTimerDriver,
  TerminalViewportController,
  type XtermLike,
} from "@/features/terminal/terminalViewportController";

afterEach(() => {
  resetTestTransports();
});

// Builds a deferred promise with external resolve/reject hooks for deterministic async tests.
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Builds a fake xterm.js view that lets tests control async write completion and emit `onData`.
function createFakeXterm(options?: { deferWrites?: boolean }) {
  const writes: string[] = [];
  let resetCount = 0;
  let clearCount = 0;
  let selection = "";
  const dataListeners = new Set<(data: string) => void>();
  const pendingWriteCallbacks: Array<() => void> = [];

  const term: XtermLike = {
    write(data: string, callback?: () => void) {
      writes.push(data);
      if (callback) {
        if (options?.deferWrites) {
          pendingWriteCallbacks.push(callback);
        } else {
          callback();
        }
      }
    },
    reset() {
      resetCount += 1;
    },
    clear() {
      clearCount += 1;
    },
    focus() {},
    hasSelection() {
      return selection.length > 0;
    },
    getSelection() {
      return selection;
    },
    clearSelection() {
      selection = "";
    },
    onData(listener) {
      dataListeners.add(listener);
      return {
        dispose() {
          dataListeners.delete(listener);
        },
      };
    },
  };

  return {
    term,
    writes,
    get resetCount() {
      return resetCount;
    },
    get clearCount() {
      return clearCount;
    },
    setSelection(text: string) {
      selection = text;
    },
    emitData(data: string) {
      for (const listener of dataListeners) {
        listener(data);
      }
    },
    flushNextWriteCallback() {
      const cb = pendingWriteCallbacks.shift();
      cb?.();
    },
  };
}

// Builds a minimal TerminalSessionInfo fixture.
function makeSession(
  overrides: Partial<TerminalSessionInfo> = {},
): TerminalSessionInfo {
  const now = Date.now();
  return {
    terminalId: "term-1",
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "",
    cwd: "/workspace/pamu",
    shell: "pwsh.exe",
    label: "Pamu",
    status: "running",
    pid: 4242,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    error: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Builds a deterministic virtual timer queue for drag-throttle resize tests.
function createManualTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { ms: number; callback: () => void }>();

  const driver: TerminalTimerDriver = {
    setTimeout(callback, ms) {
      const id = nextId++;
      scheduled.set(id, { ms, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(handle) {
      scheduled.delete(handle as unknown as number);
    },
  };

  return {
    driver,
    get pendingCount() {
      return scheduled.size;
    },
    fireAll() {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, item] of entries) {
        item.callback();
      }
    },
  };
}

// Builds a minimal KeyboardEvent-like object for pure key-policy tests.
function keyEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    type: "keydown",
    key: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    ...overrides,
  } as KeyboardEvent;
}

// Drains pending promise chains and microtasks deterministically across async controller hooks.
function flushAsyncWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("TerminalViewportController", () => {
  test("suppresses term.onData replies during snapshot replay and resumes forwarding live input afterward", async () => {
    const fakeTerm = createFakeXterm({ deferWrites: true });
    const writtenInputs: Array<{ terminalId: string; data: string }> = [];
    const listenerBox: {
      pushEvent: ((event: TerminalStreamEvent) => void) | null;
    } = { pushEvent: null };

    const snapshot: TerminalSnapshot = {
      session: makeSession(),
      seq: 5,
      scrollback: "prompt$ \x1b[c\r\n",
      truncated: false,
    };

    installTestTransports({
      agent: {
        async attachTerminal(_terminalId, onEvent) {
          listenerBox.pushEvent = onEvent;
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-1",
            snapshot,
            async detach() {},
          };
        },
        async writeTerminal(params) {
          writtenInputs.push(params);
        },
        async resizeTerminal() {
          return snapshot.session;
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
    });

    await controller.attach("term-1");
    expect(controller.isReplayingSnapshot()).toBe(true);
    expect(fakeTerm.resetCount).toBe(1);
    expect(fakeTerm.writes).toEqual(["prompt$ \x1b[c\r\n"]);

    // Device Attributes (DA/DSR) query reply emitted by xterm during replay MUST be silently dropped.
    fakeTerm.emitData("\x1b[?1;2c");
    fakeTerm.emitData("\x1b[1;1R");
    expect(writtenInputs).toEqual([]);

    // Incremental output arriving mid-replay is queued and flushed strictly after replay completes.
    listenerBox.pushEvent?.({
      type: "output",
      terminalId: "term-1",
      seq: 6,
      data: "live-after-replay\r\n",
    });
    expect(fakeTerm.writes).toEqual(["prompt$ \x1b[c\r\n"]);

    // Finish snapshot replay callback -> queued live output flushes and user input now forwards.
    fakeTerm.flushNextWriteCallback();
    expect(controller.isReplayingSnapshot()).toBe(false);
    expect(fakeTerm.writes).toEqual([
      "prompt$ \x1b[c\r\n",
      "live-after-replay\r\n",
    ]);

    fakeTerm.emitData("echo hi\r");
    expect(writtenInputs).toEqual([
      { terminalId: "term-1", data: "echo hi\r" },
    ]);

    controller.dispose();
  });

  test("enters reconnecting state on resyncRequired, detaches overflowed stream, and re-attaches fresh snapshot", async () => {
    const fakeTerm = createFakeXterm();
    const states: TerminalConnectionState[] = [];
    const droppedCounts: number[] = [];
    let attachCount = 0;
    let detachCount = 0;
    const listenerBox: {
      activeListener: ((event: TerminalStreamEvent) => void) | null;
    } = { activeListener: null };

    installTestTransports({
      agent: {
        async attachTerminal(_terminalId, onEvent) {
          attachCount += 1;
          listenerBox.activeListener = onEvent;
          const snapshot: TerminalSnapshot = {
            session: makeSession(),
            seq: attachCount * 10,
            scrollback: `snapshot-${attachCount}`,
            truncated: attachCount > 1,
          };
          onEvent({ type: "snapshot", snapshot });
          const handle: TerminalAttachmentHandle = {
            subscriptionId: `sub-${attachCount}`,
            snapshot,
            async detach() {
              detachCount += 1;
            },
          };
          return handle;
        },
        async writeTerminal() {},
        async resizeTerminal() {
          return makeSession();
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
      onConnectionStateChange(state, detail) {
        states.push(state);
        if (detail?.droppedBytes !== undefined) {
          droppedCounts.push(detail.droppedBytes);
        }
      },
    });

    await controller.attach("term-1");
    expect(attachCount).toBe(1);
    expect(fakeTerm.writes).toEqual(["snapshot-1"]);

    // Slow-consumer overflow event triggers automatic detach + reconnecting + fresh snapshot attach.
    listenerBox.activeListener?.({
      type: "resyncRequired",
      terminalId: "term-1",
      seq: 11,
      droppedBytes: 300_000,
    });

    await flushAsyncWork();

    expect(detachCount).toBe(1);
    expect(attachCount).toBe(2);
    expect(droppedCounts).toEqual([300_000]);
    expect(states).toContain("reconnecting");
    expect(states[states.length - 1]).toBe("connected");
    expect(fakeTerm.writes).toEqual(["snapshot-1", "snapshot-2"]);

    controller.dispose();
  });

  test("throttles drag resizes, deduplicates identical sizes, serializes in-flight IPC, and flushes on drag end", async () => {
    const fakeTerm = createFakeXterm();
    const timers = createManualTimers();
    const resizeCalls: Array<{ cols: number; rows: number }> = [];
    const deferreds: Array<
      ReturnType<typeof createDeferred<TerminalSessionInfo>>
    > = [];

    installTestTransports({
      agent: {
        async attachTerminal(_terminalId, onEvent) {
          const snapshot: TerminalSnapshot = {
            session: makeSession({ cols: 80, rows: 24 }),
            seq: 1,
            scrollback: "",
            truncated: false,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-resize",
            snapshot,
            async detach() {},
          };
        },
        async writeTerminal() {},
        resizeTerminal(params) {
          resizeCalls.push({ cols: params.cols, rows: params.rows });
          const deferred = createDeferred<TerminalSessionInfo>();
          deferreds.push(deferred);
          return deferred.promise;
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
      resizeThrottleMs: TERMINAL_RESIZE_THROTTLE_MS,
      timers: timers.driver,
    });

    await controller.attach("term-1");

    // Identical initial dimensions (80x24) are deduplicated immediately.
    controller.scheduleResize({ cols: 80, rows: 24 }, { dragging: true });
    expect(resizeCalls).toHaveLength(0);
    expect(timers.pendingCount).toBe(0);

    // Burst of drag resize updates arms only a single throttle timer and coalesces to latest dims.
    controller.scheduleResize({ cols: 90, rows: 26 }, { dragging: true });
    controller.scheduleResize({ cols: 95, rows: 28 }, { dragging: true });
    controller.scheduleResize({ cols: 100, rows: 30 }, { dragging: true });
    expect(resizeCalls).toHaveLength(0);
    expect(timers.pendingCount).toBe(1);

    // Throttle window fires -> sends ONLY the latest size (100x30).
    timers.fireAll();
    expect(resizeCalls).toEqual([{ cols: 100, rows: 30 }]);

    // While 100x30 IPC is still in flight, drag end flushes newer sizes (110x32 -> 120x36).
    // Serialization guarantees NO concurrent second IPC call starts until 100x30 settles.
    controller.flushResize({ cols: 110, rows: 32 });
    controller.flushResize({ cols: 120, rows: 36 });
    expect(resizeCalls).toEqual([{ cols: 100, rows: 30 }]);

    // Resolve first in-flight resize -> serialized queue immediately sends final 120x36.
    deferreds[0]?.resolve(makeSession({ cols: 100, rows: 30 }));
    await flushAsyncWork();
    expect(resizeCalls).toEqual([
      { cols: 100, rows: 30 },
      { cols: 120, rows: 36 },
    ]);

    // Resolve second resize; repeating 120x36 is deduplicated.
    deferreds[1]?.resolve(makeSession({ cols: 120, rows: 36 }));
    await flushAsyncWork();
    controller.flushResize({ cols: 120, rows: 36 });
    expect(resizeCalls).toHaveLength(2);

    controller.dispose();
  });

  test("throttles fitAddon.fit() itself during vertical drag and flushes both fit and PTY resize on drag end", async () => {
    const fakeTerm = createFakeXterm();
    const timers = createManualTimers();
    const resizeCalls: Array<{ cols: number; rows: number }> = [];
    let fitCallCount = 0;
    let currentDims = { cols: 80, rows: 24 };

    installTestTransports({
      agent: {
        async attachTerminal(_terminalId, onEvent) {
          const snapshot: TerminalSnapshot = {
            session: makeSession({ cols: 80, rows: 24 }),
            seq: 1,
            scrollback: "",
            truncated: false,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-fit",
            snapshot,
            async detach() {},
          };
        },
        async writeTerminal() {},
        async resizeTerminal(params) {
          resizeCalls.push({ cols: params.cols, rows: params.rows });
          return makeSession({ cols: params.cols, rows: params.rows });
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
      fit: () => {
        fitCallCount += 1;
        return { ...currentDims };
      },
      resizeThrottleMs: TERMINAL_RESIZE_THROTTLE_MS,
      timers: timers.driver,
    });

    await controller.attach("term-1");

    // Simulate 6 ResizeObserver ticks during a vertical drag: fit() MUST NOT run synchronously on every tick.
    for (let step = 1; step <= 6; step += 1) {
      currentDims = { cols: 80, rows: 24 + step };
      controller.requestFit({ dragging: true });
    }
    expect(fitCallCount).toBe(0);
    expect(resizeCalls).toHaveLength(0);
    expect(timers.pendingCount).toBe(1);

    // One throttle window fires -> calls fit() ONCE and sends ONE resize for the latest dimensions (80x30).
    timers.fireAll();
    await flushAsyncWork();
    expect(fitCallCount).toBe(1);
    expect(resizeCalls).toEqual([{ cols: 80, rows: 30 }]);

    // Another burst followed by drag end -> flushFit() cancels timer and immediately runs fit() + resize.
    currentDims = { cols: 80, rows: 34 };
    controller.requestFit({ dragging: true });
    expect(fitCallCount).toBe(1);
    expect(timers.pendingCount).toBe(1);

    currentDims = { cols: 80, rows: 36 };
    controller.flushFit();
    await flushAsyncWork();
    expect(fitCallCount).toBe(2);
    expect(timers.pendingCount).toBe(0);
    expect(resizeCalls).toEqual([
      { cols: 80, rows: 30 },
      { cols: 80, rows: 36 },
    ]);

    controller.dispose();
  });

  test("preserves scrollback on exited stateChanged and suppresses stdin until restarted", async () => {
    const fakeTerm = createFakeXterm();
    const writtenInputs: string[] = [];
    const sessionUpdates: TerminalSessionInfo[] = [];
    const listenerBox: {
      pushEvent: ((event: TerminalStreamEvent) => void) | null;
    } = { pushEvent: null };

    installTestTransports({
      agent: {
        async attachTerminal(_terminalId, onEvent) {
          listenerBox.pushEvent = onEvent;
          const snapshot: TerminalSnapshot = {
            session: makeSession(),
            seq: 1,
            scrollback: "test failed: assertion error\r\n",
            truncated: false,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-exit",
            snapshot,
            async detach() {},
          };
        },
        async writeTerminal(params) {
          writtenInputs.push(params.data);
        },
        async resizeTerminal() {
          return makeSession();
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
      onSessionChange: (session) => sessionUpdates.push(session),
    });

    await controller.attach("term-1");
    listenerBox.pushEvent?.({
      type: "stateChanged",
      seq: 2,
      session: makeSession({ status: "exited", pid: null, exitCode: 1 }),
    });

    // Scrollback is NOT cleared on exit, exitCode is tracked, and stdin is suppressed while exited.
    expect(fakeTerm.clearCount).toBe(0);
    expect(fakeTerm.writes).toEqual(["test failed: assertion error\r\n"]);
    expect(sessionUpdates[sessionUpdates.length - 1]?.exitCode).toBe(1);

    fakeTerm.emitData("ignored-while-exited");
    expect(writtenInputs).toEqual([]);

    // After restart transitions back to running, stdin resumes.
    listenerBox.pushEvent?.({
      type: "stateChanged",
      seq: 3,
      session: makeSession({ status: "running", pid: 9000, exitCode: null }),
    });
    fakeTerm.emitData("pwd\r");
    expect(writtenInputs).toEqual(["pwd\r"]);

    controller.dispose();
  });

  test("enforces IME yield, Mod+J bubbling, Ctrl+C copy-vs-SIGINT, single Ctrl+V paste, and safe HTTP/HTTPS link opening", async () => {
    // Active IME composition yields completely to browser/xterm.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "j", ctrlKey: true, isComposing: true }),
        platform: "windows",
        hasSelection: false,
      }),
    ).toEqual({ allowXterm: true, preventDefault: false, action: "none" });

    // Win/Linux keep Ctrl+J for TTY apps; macOS Cmd+J bubbles out to toggle the terminal drawer.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "j", ctrlKey: true }),
        platform: "windows",
        hasSelection: false,
      }),
    ).toEqual({
      allowXterm: true,
      preventDefault: false,
      action: "none",
    });
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "j", metaKey: true }),
        platform: "macos",
        hasSelection: false,
      }),
    ).toEqual({
      allowXterm: false,
      preventDefault: false,
      action: "bubble-app-shortcut",
    });

    // Ctrl+C with selection copies instead of sending SIGINT.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "c", ctrlKey: true }),
        platform: "windows",
        hasSelection: true,
      }),
    ).toEqual({ allowXterm: false, preventDefault: true, action: "copy" });

    // Ctrl+C without selection passes through to xterm to send \x03.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "c", ctrlKey: true }),
        platform: "windows",
        hasSelection: false,
      }),
    ).toEqual({ allowXterm: true, preventDefault: false, action: "none" });

    // Ctrl+V prevents native paste so clipboard text is pasted once via controller.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "v", ctrlKey: true }),
        platform: "windows",
        hasSelection: false,
      }),
    ).toEqual({ allowXterm: false, preventDefault: true, action: "paste" });

    // Web link handler permits only http/https and rejects javascript:/file: schemes.
    const opened: string[] = [];
    const opener = async (url: string) => {
      opened.push(url);
    };
    expect(await openTerminalWebLink("http://localhost:5173/app", opener)).toBe(
      true,
    );
    expect(await openTerminalWebLink("https://pamu.dev/docs", opener)).toBe(
      true,
    );
    expect(await openTerminalWebLink("javascript:alert(1)", opener)).toBe(
      false,
    );
    expect(
      await openTerminalWebLink("file:///C:/Windows/win.ini", opener),
    ).toBe(false);
    expect(opened).toEqual([
      "http://localhost:5173/app",
      "https://pamu.dev/docs",
    ]);
  });

  test("returns escape-focus on Shift+Escape across platforms while yielding to IME, blocking modals, keyup, and unmodified terminal keys", () => {
    for (const platform of ["macos", "windows", "linux"] as const) {
      expect(
        evaluateTerminalKeyEvent({
          event: keyEvent({ key: "Escape", shiftKey: true }),
          platform,
          hasSelection: false,
        }),
      ).toEqual({
        allowXterm: false,
        preventDefault: true,
        stopPropagation: true,
        action: "escape-focus",
      });
    }

    // Active IME composition yields completely to browser/xterm.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({
          key: "Escape",
          shiftKey: true,
          isComposing: true,
        }),
        platform: "windows",
        hasSelection: false,
      }),
    ).toEqual({ allowXterm: true, preventDefault: false, action: "none" });

    // Blocking modal prevents terminal focus escape from hijacking modal keyboard handling by default.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({ key: "Escape", shiftKey: true }),
        platform: "linux",
        hasSelection: false,
        modalOpen: true,
      }),
    ).toEqual({ allowXterm: true, preventDefault: false, action: "none" });

    // Opt-in modal terminals allow Shift+Escape focus escape with stopPropagation while still respecting IME.
    for (const platform of ["macos", "windows", "linux"] as const) {
      expect(
        evaluateTerminalKeyEvent({
          event: keyEvent({ key: "Escape", shiftKey: true }),
          platform,
          hasSelection: false,
          modalOpen: true,
          allowEscapeFocusInModal: true,
        }),
      ).toEqual({
        allowXterm: false,
        preventDefault: true,
        stopPropagation: true,
        action: "escape-focus",
      });
    }
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({
          key: "Escape",
          shiftKey: true,
          isComposing: true,
        }),
        platform: "macos",
        hasSelection: false,
        modalOpen: true,
        allowEscapeFocusInModal: true,
      }),
    ).toEqual({ allowXterm: true, preventDefault: false, action: "none" });

    // Keyup is suppressed from xterm without re-triggering the focus-escape action.
    expect(
      evaluateTerminalKeyEvent({
        event: keyEvent({
          type: "keyup",
          key: "Escape",
          shiftKey: true,
        }),
        platform: "macos",
        hasSelection: false,
      }),
    ).toEqual({
      allowXterm: false,
      preventDefault: true,
      stopPropagation: true,
      action: "none",
    });

    // Extra modifiers and unmodified Escape/Tab/Shift+Tab remain unaffected for the PTY.
    for (const event of [
      keyEvent({ key: "Escape" }),
      keyEvent({ key: "Tab" }),
      keyEvent({ key: "Tab", shiftKey: true }),
      keyEvent({ key: "Escape", shiftKey: true, ctrlKey: true }),
      keyEvent({ key: "Escape", shiftKey: true, metaKey: true }),
      keyEvent({ key: "Escape", shiftKey: true, altKey: true }),
    ]) {
      expect(
        evaluateTerminalKeyEvent({
          event,
          platform: "windows",
          hasSelection: false,
          modalOpen: true,
          allowEscapeFocusInModal: true,
        }),
      ).toEqual({ allowXterm: true, preventDefault: false, action: "none" });
    }
  });

  test("drains queued resize for a newly attached tab after a prior tab's in-flight resize settles", async () => {
    const fakeTerm = createFakeXterm();
    const timers = createManualTimers();
    const pendingResizes: Array<{
      terminalId: string;
      cols: number;
      rows: number;
      deferred: ReturnType<typeof createDeferred<TerminalSessionInfo>>;
    }> = [];

    installTestTransports({
      agent: {
        async attachTerminal(terminalId, onEvent) {
          const snapshot: TerminalSnapshot = {
            session: makeSession({ terminalId }),
            seq: 1,
            scrollback: "",
            truncated: false,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: `sub-${terminalId}`,
            snapshot,
            async detach() {},
          };
        },
        async writeTerminal() {},
        resizeTerminal({ terminalId, cols, rows }) {
          const deferred = createDeferred<TerminalSessionInfo>();
          pendingResizes.push({ terminalId, cols, rows, deferred });
          return deferred.promise;
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
      timers: timers.driver,
    });

    await controller.attach("term-1");
    controller.flushResize({ cols: 90, rows: 30 });
    expect(pendingResizes.map((r) => [r.terminalId, r.cols, r.rows])).toEqual([
      ["term-1", 90, 30],
    ]);

    // Switch to tab 2 while tab 1's resize RPC is still in flight, then queue tab 2 dims.
    await controller.attach("term-2");
    controller.flushResize({ cols: 120, rows: 42 });
    expect(pendingResizes).toHaveLength(1);

    // Resolving tab 1's resize must unlock and pump tab 2's queued dimensions.
    pendingResizes[0]?.deferred.resolve(
      makeSession({ terminalId: "term-1", cols: 90, rows: 30 }),
    );
    await flushAsyncWork();

    expect(pendingResizes.map((r) => [r.terminalId, r.cols, r.rows])).toEqual([
      ["term-1", 90, 30],
      ["term-2", 120, 42],
    ]);
    pendingResizes[1]?.deferred.resolve(
      makeSession({ terminalId: "term-2", cols: 120, rows: 42 }),
    );
    await flushAsyncWork();
    controller.dispose();
  });

  test("round9: ignores out-of-order stateChanged and stale resizeTerminal reverting exited session to running", async () => {
    const timers = createManualTimers();
    const fakeTerm = createFakeXterm();
    const sessionChanges: string[] = [];
    const pendingResize = createDeferred<TerminalSessionInfo>();
    let emitEvent!: (
      event:
        | { type: "snapshot"; snapshot: TerminalSnapshot }
        | { type: "stateChanged"; seq: number; session: TerminalSessionInfo },
    ) => void;

    installTestTransports({
      agent: {
        async attachTerminal(terminalId, onEvent) {
          emitEvent = onEvent;
          const snapshot: TerminalSnapshot = {
            session: makeSession({ terminalId, status: "running" }),
            seq: 5,
            scrollback: "",
            truncated: false,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: `sub-${terminalId}`,
            snapshot,
            async detach() {},
          };
        },
        resizeTerminal: () => pendingResize.promise,
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
      timers: timers.driver,
      onSessionChange: (session) => sessionChanges.push(session.status),
    });

    await controller.attach("term-r9");
    controller.flushResize({ cols: 100, rows: 32 });
    emitEvent({
      type: "stateChanged",
      seq: 6,
      session: makeSession({ terminalId: "term-r9", status: "exited" }),
    });
    // Out-of-order seq <= 6 must be dropped.
    emitEvent({
      type: "stateChanged",
      seq: 5,
      session: makeSession({ terminalId: "term-r9", status: "running" }),
    });
    // Late resize response reporting running must not revert exited session.
    pendingResize.resolve(
      makeSession({ terminalId: "term-r9", status: "running" }),
    );
    await flushAsyncWork();
    expect(sessionChanges).toEqual(["running", "exited"]);
    controller.dispose();
  });

  test("slices oversized pastes safely along UTF-8 codepoint and ESC/VT escape boundaries", () => {
    const encoder = new TextEncoder();

    // Multi-byte CJK (3 bytes) and emoji surrogate pairs (4 bytes) never split mid-character.
    const unicodePayload = `${BRACKETED_PASTE_START}${"中😀a".repeat(20_000)}${BRACKETED_PASTE_END}`;
    const chunks = sliceTerminalInputChunks(
      unicodePayload,
      TERMINAL_MAX_WRITE_BYTES,
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(unicodePayload);
    for (const chunk of chunks) {
      expect(encoder.encode(chunk).byteLength).toBeLessThanOrEqual(
        TERMINAL_MAX_WRITE_BYTES,
      );
      // No lone UTF-16 surrogates left at chunk boundaries.
      expect(chunk.includes("\uFFFD")).toBe(false);
      const first = chunk.charCodeAt(0);
      const last = chunk.charCodeAt(chunk.length - 1);
      expect(first < 0xdc00 || first > 0xdfff).toBe(true);
      expect(last < 0xd800 || last > 0xdbff).toBe(true);
    }

    // Escape sequences straddling the byte cap are pulled cleanly into the next chunk.
    const escPayload = `${"a".repeat(12)}\x1b[201~tail`;
    const escChunks = sliceTerminalInputChunks(escPayload, 15);
    expect(escChunks).toEqual(["a".repeat(12), "\x1b[201~tail"]);

    const oscPayload = `${"b".repeat(10)}\x1b]0;hi\x07end`;
    const oscChunks = sliceTerminalInputChunks(oscPayload, 14);
    expect(oscChunks).toEqual(["b".repeat(10), "\x1b]0;hi\x07end"]);

    const stPayload = `${"c".repeat(10)}\x1b]0;hi\x1b\\ok`;
    const stChunks = sliceTerminalInputChunks(stPayload, 17);
    expect(stChunks).toEqual(["c".repeat(10), "\x1b]0;hi\x1b\\ok"]);
  });

  test("serializes oversized bracketed paste chunks and aborts with closing sequence on Ctrl+C / Ctrl+D", async () => {
    const fakeTerm = createFakeXterm();
    const writes: Array<{
      data: string;
      deferred: ReturnType<typeof createDeferred<void>>;
    }> = [];

    installTestTransports({
      agent: {
        async attachTerminal(terminalId, onEvent) {
          const snapshot: TerminalSnapshot = {
            session: makeSession({ terminalId, status: "running" }),
            seq: 1,
            scrollback: "",
            truncated: false,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-paste",
            snapshot,
            async detach() {},
          };
        },
        writeTerminal({ data }) {
          const deferred = createDeferred<void>();
          writes.push({ data, deferred });
          return deferred.promise;
        },
        async resizeTerminal() {
          return makeSession();
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
    });
    await controller.attach("term-1");

    // 1. Oversized bracketed paste (> 3 chunks) aborted mid-flight by Ctrl+C (\x03):
    const bigBracketed = `${BRACKETED_PASTE_START}${"x".repeat(TERMINAL_MAX_WRITE_BYTES * 2 + 128)}${BRACKETED_PASTE_END}`;
    fakeTerm.emitData(bigBracketed);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.data.startsWith(BRACKETED_PASTE_START)).toBe(true);
    expect(writes[0]?.data.length).toBeLessThanOrEqual(
      TERMINAL_MAX_WRITE_BYTES,
    );

    // Pressing Ctrl+C clears remaining paste chunks, closes paste mode once, and forwards \x03.
    fakeTerm.emitData("\x03");
    writes[0]?.deferred.resolve();
    await flushAsyncWork();
    expect(writes.map((w) => w.data)).toEqual([
      writes[0]?.data ?? "",
      BRACKETED_PASTE_END,
    ]);

    writes[1]?.deferred.resolve();
    await flushAsyncWork();
    expect(writes.map((w) => w.data)).toEqual([
      writes[0]?.data ?? "",
      BRACKETED_PASTE_END,
      "\x03",
    ]);

    writes[2]?.deferred.resolve();
    await flushAsyncWork();

    // A second Ctrl+C after paste mode already closed sends ONLY \x03 (no duplicate closing sequence).
    fakeTerm.emitData("\x03");
    expect(writes.map((w) => w.data).slice(3)).toEqual(["\x03"]);
    writes[3]?.deferred.resolve();
    await flushAsyncWork();

    // 2. Oversized bracketed paste aborted mid-flight by Ctrl+D (\x04) closes paste mode and sends \x04.
    const beforeCtrlD = writes.length;
    fakeTerm.emitData(bigBracketed);
    expect(writes).toHaveLength(beforeCtrlD + 1);
    fakeTerm.emitData("\x04");
    writes[beforeCtrlD]?.deferred.resolve();
    await flushAsyncWork();
    expect(writes[beforeCtrlD + 1]?.data).toBe(BRACKETED_PASTE_END);
    writes[beforeCtrlD + 1]?.deferred.resolve();
    await flushAsyncWork();
    expect(writes[beforeCtrlD + 2]?.data).toBe("\x04");
    writes[beforeCtrlD + 2]?.deferred.resolve();
    await flushAsyncWork();

    // 3. Non-bracketed oversized paste aborted by Ctrl+C clears queue WITHOUT sending \x1b[201~.
    const beforePlain = writes.length;
    fakeTerm.emitData("p".repeat(TERMINAL_MAX_WRITE_BYTES * 2));
    expect(writes).toHaveLength(beforePlain + 1);
    fakeTerm.emitData("\x03");
    writes[beforePlain]?.deferred.resolve();
    await flushAsyncWork();
    expect(writes.slice(beforePlain + 1).map((w) => w.data)).toEqual(["\x03"]);
    writes[beforePlain + 1]?.deferred.resolve();
    await flushAsyncWork();

    controller.dispose();
  });

  test("passes through Ctrl+C, Ctrl+D, and Ctrl+Z during snapshot replay while still suppressing DA/DSR auto-replies", async () => {
    const fakeTerm = createFakeXterm({ deferWrites: true });
    const writtenInputs: string[] = [];

    installTestTransports({
      agent: {
        async attachTerminal(terminalId, onEvent) {
          const snapshot: TerminalSnapshot = {
            session: makeSession({ terminalId, status: "running" }),
            seq: 10,
            scrollback: "flooding...\x1b[c\r\n",
            truncated: true,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-resync-ctrl",
            snapshot,
            async detach() {},
          };
        },
        async writeTerminal({ data }) {
          writtenInputs.push(data);
        },
        async resizeTerminal() {
          return makeSession();
        },
      },
    });

    const controller = new TerminalViewportController({
      term: fakeTerm.term,
    });
    await controller.attach("term-1", { reconnecting: true });
    expect(controller.isReplayingSnapshot()).toBe(true);

    // Historical query replies and normal text stay suppressed during replay.
    fakeTerm.emitData("\x1b[?1;2c");
    fakeTerm.emitData("\x1b[1;1R");
    fakeTerm.emitData("normal-text");
    expect(writtenInputs).toEqual([]);

    // Interrupt control bytes (\x03, \x04, \x1a) pass through immediately even while replaying!
    fakeTerm.emitData("\x03");
    await flushAsyncWork();
    fakeTerm.emitData("\x04");
    await flushAsyncWork();
    fakeTerm.emitData("\x1a");
    await flushAsyncWork();
    expect(writtenInputs).toEqual(["\x03", "\x04", "\x1a"]);

    fakeTerm.flushNextWriteCallback();
    controller.dispose();
  });
});
