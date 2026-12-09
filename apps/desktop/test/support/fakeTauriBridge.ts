/**
 * Test-only doubles for the `ui/agent/tauri/` adapter layer.
 * Imported exclusively by `tauri/*.test.ts` suites and never by production code; provides an
 * in-memory `TauriBridge` that records every invoke in call order, resolves scripted command
 * handlers, and exposes manual control over window state, drag-drop payloads, event listeners,
 * and terminal ack timers without touching `@tauri-apps/api` or wall-clock time.
 */

import type {
  TauriBridge,
  TauriChannel,
  TauriWindowDragDropEvent,
  TauriWindowPort,
} from "@/agent/tauri/bridge";
import type { TerminalAckTimerDriver } from "@/agent/tauri/runtime";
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

/** Deterministic timer driver plus manual flush control for terminal ack batching. */
export interface ManualAckTimers {
  driver: TerminalAckTimerDriver;
  readonly pendingCount: number;
  fireAll(): void;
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

// Creates a deterministic manual timer driver that only fires when the test flushes it.
export function createManualAckTimers(): ManualAckTimers {
  let nextId = 1;
  const tasks = new Map<number, () => void>();
  const driver: TerminalAckTimerDriver = {
    // Stores the callback under a fresh numeric handle instead of scheduling wall-clock time.
    setTimeout(callback) {
      const id = nextId++;
      tasks.set(id, callback);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    // Drops the callback stored under the handle.
    clearTimeout(handle) {
      tasks.delete(handle as unknown as number);
    },
  };
  return {
    driver,
    // Exposes the number of stored callbacks that have not been fired or cleared.
    get pendingCount() {
      return tasks.size;
    },
    // Fires and clears every stored callback in scheduling order.
    fireAll() {
      const pending = [...tasks.values()];
      tasks.clear();
      for (const callback of pending) {
        callback();
      }
    },
  };
}
