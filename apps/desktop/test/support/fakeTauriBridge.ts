/**
 * Test-only doubles for `ui/agent/bridge.ts` and `tauri-specta` generated `@pamu/contracts` bindings.
 * Wires `@tauri-apps/api/mocks` (`mockIPC`) so real `packages/contracts/bindings.ts` command AND
 * event wrappers execute end-to-end, recording every invoke in call order, resolving scripted
 * handlers, and exposing synchronous event emission plus manual window controls.
 */

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  setTauriBridgeOverride,
  type TauriBridge,
  type TauriChannel,
  type TauriWindowDragDropEvent,
  type TauriWindowPort,
} from "@/agent/bridge";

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
  initialMinimized?: boolean;
  handlers?: Record<string, FakeCommandHandler>;
}

/** In-memory bridge plus manual emission and inspection handles for test assertions. */
export interface FakeTauriBridge {
  bridge: TauriBridge;
  invokes: RecordedInvoke[];
  windowCalls: string[];
  setMaximized(next: boolean): void;
  setMinimized(next: boolean): void;
  emitResize(): Promise<void>;
  emitDragDrop(event: TauriWindowDragDropEvent): void;
  emit(event: string, payload: unknown): void;
  listenerCount(event: string): number;
}

interface ActiveIpcDispatcher {
  dispatch(cmd: string, rawArgs: unknown): unknown;
}

let installedWindowShim = false;
let activeDispatcher: ActiveIpcDispatcher | null = null;
const recordedIpcCommands = new Set<string>();
const recordedIpcEvents = new Set<string>();

// Returns every app IPC command and host event exercised through `installFakeTauriBridge` in this process.
export function getRecordedIpcCoverage(): {
  commands: ReadonlySet<string>;
  events: ReadonlySet<string>;
} {
  return { commands: recordedIpcCommands, events: recordedIpcEvents };
}

// Ensures `globalThis.window` exists for `@tauri-apps/api/mocks` when tests run without happy-dom.
function ensureWindowForMockIpc(): void {
  if (typeof Reflect.get(globalThis, "window") === "undefined") {
    Reflect.set(globalThis, "window", globalThis);
    installedWindowShim = true;
  }
}

// Tears down `@tauri-apps/api/mocks` state and removes any window shim installed by this helper.
function teardownMockIpc(): void {
  activeDispatcher = null;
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

// Invokes Tauri's registered mock callback synchronously for one emitted event frame.
function runMockTauriCallback(
  handlerId: number,
  event: string,
  payload: unknown,
): void {
  const win = Reflect.get(globalThis, "window") as
    | {
        __TAURI_INTERNALS__?: {
          runCallback?: (id: number, data: unknown) => void;
        };
      }
    | undefined;
  win?.__TAURI_INTERNALS__?.runCallback?.(handlerId, {
    event,
    id: handlerId,
    payload,
  });
}

// Builds the in-memory TauriWindowPort plus its manual resize/drag-drop/maximize/minimize controls.
function createFakeWindowPort(
  initialMaximized: boolean,
  initialMinimized: boolean,
) {
  const windowCalls: string[] = [];
  const resizeListeners = new Set<() => void | Promise<void>>();
  const dragDropListeners = new Set<
    (event: TauriWindowDragDropEvent) => void
  >();
  let maximized = initialMaximized;
  let minimized = initialMinimized;

  const port: TauriWindowPort = {
    // Records a minimize call and marks the tracked minimized state without touching maximized state.
    async minimize() {
      windowCalls.push("minimize");
      minimized = true;
    },
    // Returns the tracked minimized state.
    async isMinimized() {
      return minimized;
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
    // Overrides the tracked minimized state reported by the fake window port.
    setMinimized(next: boolean) {
      minimized = next;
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

// Creates an in-memory TauriBridge and IPC/event dispatcher wired into `@tauri-apps/api/mocks`.
function createFakeTauriRuntime(
  options: FakeTauriBridgeOptions = {},
): FakeTauriBridge & { dispatcher: ActiveIpcDispatcher } {
  const invokes: RecordedInvoke[] = [];
  const eventListeners = new Map<string, Set<number>>();
  const handlers = options.handlers ?? {};
  const fakeWindow = createFakeWindowPort(
    options.initialMaximized ?? false,
    options.initialMinimized ?? false,
  );
  let uuidSeq = 0;

  const bridge: TauriBridge = {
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

  const dispatcher: ActiveIpcDispatcher = {
    // Routes `@tauri-apps/api/event` plugin calls to the local listener map and records all app commands.
    dispatch(cmd: string, rawArgs: unknown) {
      if (cmd === "plugin:event|listen") {
        const { event, handler } = rawArgs as {
          event: string;
          handler: number;
        };
        recordedIpcEvents.add(event);
        let bucket = eventListeners.get(event);
        if (!bucket) {
          bucket = new Set();
          eventListeners.set(event, bucket);
        }
        bucket.add(handler);
        return handler;
      }
      if (cmd === "plugin:event|unlisten") {
        const { event, eventId } = rawArgs as {
          event: string;
          eventId: number;
        };
        eventListeners.get(event)?.delete(eventId);
        return null;
      }
      if (cmd === "plugin:event|emit") {
        const { event, payload } = rawArgs as {
          event: string;
          payload: unknown;
        };
        for (const handlerId of [...(eventListeners.get(event) ?? [])]) {
          runMockTauriCallback(handlerId, event, payload);
        }
        return null;
      }
      const args = normalizeInvokeArgs(rawArgs);
      recordedIpcCommands.add(cmd);
      invokes.push({ command: cmd, args });
      const handler = handlers[cmd];
      return handler ? handler(args) : undefined;
    },
  };

  return {
    bridge,
    dispatcher,
    invokes,
    windowCalls: fakeWindow.windowCalls,
    setMaximized: fakeWindow.setMaximized,
    setMinimized: fakeWindow.setMinimized,
    emitResize: fakeWindow.emitResize,
    emitDragDrop: fakeWindow.emitDragDrop,
    // Delivers one payload synchronously through `@tauri-apps/api/mocks` callbacks for every active listener.
    emit(event: string, payload: unknown) {
      for (const handlerId of [...(eventListeners.get(event) ?? [])]) {
        runMockTauriCallback(handlerId, event, payload);
      }
    },
    // Returns the number of active listeners registered via `@tauri-apps/api/event` for the event name.
    listenerCount(event: string) {
      return eventListeners.get(event)?.size ?? 0;
    },
  };
}

// Installs a scoped fake TauriBridge override plus `@tauri-apps/api/mocks` IPC/event routing and returns a restore callback.
export function installFakeTauriBridge(
  options: FakeTauriBridgeOptions = {},
): FakeTauriBridge & { restore(): void } {
  const { dispatcher, ...fake } = createFakeTauriRuntime(options);
  const previousBridge = setTauriBridgeOverride(fake.bridge);
  const previousDispatcher = activeDispatcher;
  activeDispatcher = dispatcher;
  ensureWindowForMockIpc();
  mockIPC((cmd, args) => dispatcher.dispatch(cmd, args));

  let restored = false;
  return {
    ...fake,
    restore() {
      if (restored) return;
      restored = true;
      setTauriBridgeOverride(previousBridge);
      activeDispatcher = previousDispatcher;
      if (previousDispatcher === null) {
        teardownMockIpc();
      } else {
        mockIPC((cmd, args) => previousDispatcher.dispatch(cmd, args));
      }
    },
  };
}

// Clears any active TauriBridge override and `@tauri-apps/api/mocks` state left by a bridge test.
export function resetTauriBridge(): void {
  setTauriBridgeOverride(null);
  teardownMockIpc();
}
