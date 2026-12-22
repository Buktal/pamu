/**
 * Test-only doubles for `ui/agent/bridge.ts` and `tauri-specta` generated `@pamu/contracts` bindings.
 * Provides an in-memory `TauriBridge` wired into `@tauri-apps/api/mocks` (`mockIPC`) so real
 * `packages/contracts/bindings.ts` command wrappers execute, record every invoke in call order,
 * resolve scripted handlers, and expose manual control over window state, drag-drop, and events.
 */

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  setTauriBridgeOverride,
  type TauriBridge,
  type TauriChannel,
  type TauriWindowDragDropEvent,
  type TauriWindowPort,
} from "@/agent/bridge";
import type { UnlistenFn } from "@/agent/transport";

/** One recorded low-level IPC invocation with its exact command name and argument object. */
export interface RecordedInvoke {
  command: string;
  args: Record<string, unknown> | undefined;
}

/** Scripted handler resolving or rejecting one fake IPC command. */
export type FakeCommandHandler = (
  args: Record<string, unknown> | undefined,
) => unknown;

/** Options shaping host detection, window state, and scripted commands of the fake bridge. */
export interface FakeTauriBridgeOptions {
  isTauri?: boolean;
  initialMaximized?: boolean;
  handlers?: Record<string, FakeCommandHandler>;
}

/** In-memory bridge plus manual emission and inspection handles for test assertions. */
export interface FakeTauriBridge {
  bridge: TauriBridge;
  invokes: RecordedInvoke[];
  windowCalls: string[];
  setMaximized(next: boolean): void;
  emitResize(): Promise<void>;
  emitDragDrop(event: TauriWindowDragDropEvent): void;
  emit(event: string, payload: unknown): void;
  listenerCount(event: string): number;
}

let installedWindowShim = false;

// Ensures `globalThis.window` exists for `@tauri-apps/api/mocks` when tests run without happy-dom.
function ensureWindowForMockIpc(): void {
  if (typeof Reflect.get(globalThis, "window") === "undefined") {
    Reflect.set(globalThis, "window", globalThis);
    installedWindowShim = true;
  }
}

// Tears down `@tauri-apps/api/mocks` state and removes any window shim installed by this helper.
function teardownMockIpc(): void {
  if (typeof Reflect.get(globalThis, "window") !== "undefined") {
    clearMocks();
  }
  if (installedWindowShim) {
    Reflect.deleteProperty(globalThis, "window");
    installedWindowShim = false;
  }
}

// Normalizes `@tauri-apps/api/core`'s default empty `{}` invoke payload back to `undefined` for zero-arg commands.
function normalizeInvokeArgs(
  rawArgs: unknown,
): Record<string, unknown> | undefined {
  if (rawArgs === undefined || rawArgs === null) {
    return undefined;
  }
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    const record = rawArgs as Record<string, unknown>;
    return Object.keys(record).length === 0 ? undefined : record;
  }
  return rawArgs as Record<string, unknown>;
}

// Builds the in-memory TauriWindowPort plus its manual resize/drag-drop/maximize controls.
function createFakeWindowPort(initialMaximized: boolean) {
  const windowCalls: string[] = [];
  const resizeListeners = new Set<() => void | Promise<void>>();
  const dragDropListeners = new Set<
    (event: TauriWindowDragDropEvent) => void
  >();
  let maximized = initialMaximized;

  const port: TauriWindowPort = {
    // Records a minimize call without touching the tracked maximized state.
    async minimize() {
      windowCalls.push("minimize");
    },
    // Records a toggle call and flips the tracked maximized state.
    async toggleMaximize() {
      windowCalls.push("toggleMaximize");
      maximized = !maximized;
    },
    // Returns the tracked maximized state.
    async isMaximized() {
      return maximized;
    },
    // Records a close call.
    async close() {
      windowCalls.push("close");
    },
    // Registers a resize listener and returns its removal function.
    async onResized(handler) {
      resizeListeners.add(handler);
      return () => {
        resizeListeners.delete(handler);
      };
    },
    // Registers a drag-drop listener and returns its removal function.
    async onDragDropEvent(handler) {
      dragDropListeners.add(handler);
      return () => {
        dragDropListeners.delete(handler);
      };
    },
  };

  return {
    port,
    windowCalls,
    // Overrides the tracked maximized state reported by the fake window port.
    setMaximized(next: boolean) {
      maximized = next;
    },
    // Invokes every registered resize listener in registration order.
    async emitResize() {
      for (const listener of [...resizeListeners]) {
        await listener();
      }
    },
    // Delivers one drag-drop event to every registered listener.
    emitDragDrop(event: TauriWindowDragDropEvent) {
      for (const listener of [...dragDropListeners]) {
        listener(event);
      }
    },
  };
}

// Creates an in-memory TauriBridge that records invokes and exposes manual window/event controls.
export function createFakeTauriBridge(
  options: FakeTauriBridgeOptions = {},
): FakeTauriBridge {
  const invokes: RecordedInvoke[] = [];
  const listeners = new Map<
    string,
    Set<(event: { payload: unknown }) => void>
  >();
  const handlers = options.handlers ?? {};
  const fakeWindow = createFakeWindowPort(options.initialMaximized ?? false);
  let uuidSeq = 0;

  const bridge: TauriBridge = {
    // Records the invocation in call order and resolves the scripted handler, or undefined when none is scripted.
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      invokes.push({ command, args });
      const handler = handlers[command];
      if (!handler) {
        return undefined as T;
      }
      return (await handler(args)) as T;
    },
    // Registers one listener under the event name and returns its removal function.
    async listen<T>(
      event: string,
      handler: (event: { payload: T }) => void,
    ): Promise<UnlistenFn> {
      let bucket = listeners.get(event);
      if (!bucket) {
        bucket = new Set();
        listeners.set(event, bucket);
      }
      const wrapped = handler as (event: { payload: unknown }) => void;
      bucket.add(wrapped);
      return () => {
        bucket?.delete(wrapped);
      };
    },
    // Creates a channel double whose `onmessage` the test drives through the captured reference.
    createChannel<T>(): TauriChannel<T> {
      return { onmessage: () => {} };
    },
    // Returns the shared fake window port.
    getCurrentWindow: () => fakeWindow.port,
    // Reports the scripted host detection, defaulting to the desktop host.
    isTauri: () => options.isTauri ?? true,
    // Mints a deterministic sequential subscription identifier.
    randomUUID: () => `sub-${++uuidSeq}`,
  };

  return {
    bridge,
    invokes,
    windowCalls: fakeWindow.windowCalls,
    setMaximized: fakeWindow.setMaximized,
    emitResize: fakeWindow.emitResize,
    emitDragDrop: fakeWindow.emitDragDrop,
    // Delivers one payload to every listener registered for the event name.
    emit(event: string, payload: unknown) {
      for (const handler of [...(listeners.get(event) ?? [])]) {
        handler({ payload });
      }
    },
    // Returns the number of listeners currently registered for the event name.
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

// Installs a scoped fake TauriBridge override plus `@tauri-apps/api/mocks` IPC routing and returns a restore callback.
export function installFakeTauriBridge(
  options: FakeTauriBridgeOptions = {},
): FakeTauriBridge & { restore(): void } {
  const fake = createFakeTauriBridge(options);
  const previous = setTauriBridgeOverride(fake.bridge);
  ensureWindowForMockIpc();
  mockIPC((cmd, args) => fake.bridge.invoke(cmd, normalizeInvokeArgs(args)), {
    shouldMockEvents: true,
  });
  let restored = false;
  return {
    ...fake,
    restore() {
      if (restored) return;
      restored = true;
      setTauriBridgeOverride(previous);
      if (previous === null) {
        teardownMockIpc();
      } else {
        mockIPC(
          (cmd, args) => previous.invoke(cmd, normalizeInvokeArgs(args)),
          { shouldMockEvents: true },
        );
      }
    },
  };
}

// Clears any active TauriBridge override and `@tauri-apps/api/mocks` state left by a bridge test.
export function resetTauriBridge(): void {
  setTauriBridgeOverride(null);
  teardownMockIpc();
}
