/**
 * Low-level Tauri runtime bridge: the only module that imports `@tauri-apps/api/*`.
 * Defines the injectable `TauriBridge` port consumed by the desktop adapter command shards, the
 * production bridge bound to the live Tauri WebView, and the shared helpers that decode every
 * command rejection once into `CommandFailure` and guard event payloads at the subscription boundary.
 */
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { decodeCommandFailure } from "../errors";
import type { UnlistenFn } from "../transport";

/** Streaming message channel contract matching `@tauri-apps/api/core`'s `Channel<T>`. */
export interface TauriChannel<T> {
  onmessage: (response: T) => void;
}

/**
 * Drag-and-drop event envelope mirroring the payload delivered by `@tauri-apps/api/window`'s
 * `Window.onDragDropEvent` (upstream `DragDropEvent`). Positions are typed as plain `{ x, y }`
 * because the IPC payload is a deserialized object, not the upstream `PhysicalPosition` class instance.
 * `defaultTauriBridge` binds the real `Window` to this shape, so a drifting mirror fails type-checking.
 */
export interface TauriWindowDragDropEvent {
  payload:
    | {
        type: "enter" | "drop";
        paths: string[];
        position: { x: number; y: number };
      }
    | {
        type: "over";
        position: { x: number; y: number };
      }
    | {
        type: "leave";
      };
}

/** Narrow window control port matching `@tauri-apps/api/window`'s `Window` subset used by Pamu. */
export interface TauriWindowPort {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  isMaximized(): Promise<boolean>;
  close(): Promise<void>;
  onResized(handler: () => void | Promise<void>): Promise<UnlistenFn>;
  onDragDropEvent(
    handler: (event: TauriWindowDragDropEvent) => void,
  ): Promise<UnlistenFn>;
}

/** Injectable low-level Tauri runtime port used by the desktop adapter shards and their unit tests. */
export interface TauriBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
  createChannel<T>(): TauriChannel<T>;
  getCurrentWindow(): TauriWindowPort;
  isTauri(): boolean;
  randomUUID(): string;
}

/** Typed Tauri command invoker whose rejections are always decoded `CommandFailure` errors. */
export type BridgeInvoker = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** Production Tauri bridge bound directly to `@tauri-apps/api/*`. */
export const defaultTauriBridge: TauriBridge = {
  invoke: (command, args) => invoke(command, args),
  listen: (event, handler) => listen(event, handler),
  createChannel: <T>() => new Channel<T>(),
  getCurrentWindow: () => getCurrentWindow(),
  isTauri: () => isTauri(),
  randomUUID: () => crypto.randomUUID(),
};

// Returns whether the UI is currently running inside the native Tauri desktop WebView.
export function isDesktopHost(
  bridge: TauriBridge = defaultTauriBridge,
): boolean {
  return bridge.isTauri();
}

// Binds `bridge` into a typed command invoker shared by every adapter command shard.
export function createBridgeInvoker(
  bridge: Pick<TauriBridge, "invoke">,
): BridgeInvoker {
  // Single decoding point: every rejection becomes a `CommandFailure` before it reaches the UI.
  return async <T>(command: string, args?: Record<string, unknown>) => {
    try {
      return await bridge.invoke<T>(command, args);
    } catch (error) {
      throw decodeCommandFailure(error);
    }
  };
}

// Subscribes to one Tauri event on `bridge` and forwards only payloads accepted by `guard`.
export function listenGuarded<T>(
  bridge: Pick<TauriBridge, "listen">,
  eventName: string,
  guard: (value: unknown) => value is T,
  onPayload: (payload: T) => void,
): Promise<UnlistenFn> {
  return bridge.listen<unknown>(eventName, (event) => {
    if (guard(event.payload)) {
      onPayload(event.payload);
    }
  });
}
