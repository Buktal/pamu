/**
 * Single typed Tauri IPC bridge for the desktop UI: the only module importing `@tauri-apps/api/*`.
 * Exposes `unwrapCommand` / `unwrapVoidCommand` (single-point `CommandFailure` decoding over
 * `tauri-specta` generated bindings), `listenEvent` over the authoritative `HostEventMap`,
 * channel/window helpers, and an optional test bridge override.
 */
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityAuthEvent,
  type CommandFailureEnvelope,
  type DesktopUpdateState,
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  GIT_CHANGED_EVENT,
  type GitChangedEvent,
  MENU_ACTION_EVENT,
  type MenuAction,
  NOTIFICATION_CLICKED_EVENT,
  type NotificationClickedEvent,
  PROVIDER_AUTH_CHANGED_EVENT,
  type ProviderAuthChangedEvent,
  RUNTIME_QUOTA_UPDATED_EVENT,
  RUNTIME_THREAD_ACTIVITY_EVENT,
  type RuntimeExitSummary,
  type RuntimeQuotaUpdatedEvent,
  type ThreadActivityEvent,
  UPDATER_STATE_EVENT,
  WORKSPACE_DIRS_CHANGED_EVENT,
  WORKTREE_CREATION_PROGRESS_EVENT,
  type WorkspaceDirectoriesChangedEvent,
  type WorktreeCreationProgressEvent,
} from "@pamu/contracts";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow as getNativeCurrentWindow } from "@tauri-apps/api/window";
import { decodeCommandFailure } from "./errors";
import type { UnlistenFn } from "./transport";

/** Streaming message channel contract matching `@tauri-apps/api/core`'s `Channel<T>`. */
export interface TauriChannel<T> {
  onmessage: (response: T) => void;
}

/** Result union returned by `tauri-specta` v2 generated command wrappers (`ErrorHandlingMode::Result`). */
export type SpectaCommandResult<T> =
  | { status: "ok"; data: T }
  | { status: "error"; error: CommandFailureEnvelope };

/**
 * Drag-and-drop event envelope matching `@tauri-apps/api/window`'s `Window.onDragDropEvent`.
 * Positions are plain `{ x, y }` objects as delivered across Tauri IPC.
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

/** Narrow window control port matching the `@tauri-apps/api/window` subset used by Pamu. */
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

/** Injectable low-level Tauri runtime port bound in production and overridden in bridge tests. */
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

/** Typed map from Rust-emitted desktop event names to their `@pamu/contracts` payload types. */
export interface HostEventMap {
  [ANTIGRAVITY_AUTH_EVENT]: AntigravityAuthEvent;
  [EXIT_PROMPT_EVENT]: RuntimeExitSummary;
  [EXIT_SETTLING_EVENT]: unknown;
  [GIT_CHANGED_EVENT]: GitChangedEvent;
  [MENU_ACTION_EVENT]: MenuAction;
  [NOTIFICATION_CLICKED_EVENT]: NotificationClickedEvent;
  [PROVIDER_AUTH_CHANGED_EVENT]: ProviderAuthChangedEvent;
  [RUNTIME_QUOTA_UPDATED_EVENT]: RuntimeQuotaUpdatedEvent;
  [RUNTIME_THREAD_ACTIVITY_EVENT]: ThreadActivityEvent;
  [UPDATER_STATE_EVENT]: DesktopUpdateState;
  [WORKSPACE_DIRS_CHANGED_EVENT]: WorkspaceDirectoriesChangedEvent;
  [WORKTREE_CREATION_PROGRESS_EVENT]: WorktreeCreationProgressEvent;
}

/** Union of all known desktop host event names. */
export type HostEventName = keyof HostEventMap;

/** Production Tauri bridge bound directly to `@tauri-apps/api/*`. */
export const defaultTauriBridge: TauriBridge = {
  invoke: (command, args) => invoke(command, args),
  listen: (event, handler) => listen(event, handler),
  createChannel: <T>() => new Channel<T>(),
  getCurrentWindow: () => getNativeCurrentWindow(),
  isTauri: () => isTauri(),
  randomUUID: () => crypto.randomUUID(),
};

let tauriBridgeOverride: TauriBridge | null = null;

// Returns the active bridge override or the production Tauri bridge.
export function getTauriBridge(): TauriBridge {
  return tauriBridgeOverride ?? defaultTauriBridge;
}

// Sets or clears a scoped TauriBridge override for tests and returns the previous override.
export function setTauriBridgeOverride(
  bridge: TauriBridge | null,
): TauriBridge | null {
  const previous = tauriBridgeOverride;
  tauriBridgeOverride = bridge;
  return previous;
}

// Returns whether the UI is currently running inside the native Tauri desktop WebView.
export function isDesktopHost(bridge: TauriBridge = getTauriBridge()): boolean {
  return bridge.isTauri();
}

// Executes one generated `tauri-specta` command and decodes every failure envelope or rejection once into `CommandFailure`.
export async function unwrapCommand<T>(
  call: () => Promise<SpectaCommandResult<T>>,
): Promise<T> {
  try {
    const result = await call();
    if (result.status === "error") {
      throw decodeCommandFailure(result.error);
    }
    return result.data;
  } catch (error) {
    throw decodeCommandFailure(error);
  }
}

// Executes one void-returning generated `tauri-specta` command and discards its unit `null` payload.
export async function unwrapVoidCommand(
  call: () => Promise<SpectaCommandResult<null>>,
): Promise<void> {
  await unwrapCommand(call);
}

// Subscribes to one typed in-process Rust host event without redundant runtime payload re-validation.
export function listenEvent<K extends HostEventName>(
  event: K,
  onPayload: (payload: HostEventMap[K]) => void,
): Promise<UnlistenFn> {
  return getTauriBridge().listen<HostEventMap[K]>(event, (received) => {
    onPayload(received.payload);
  });
}

// Creates a typed streaming channel compatible with `tauri-specta` `Channel<T>` command parameters.
export function createChannel<T>(): Channel<T> {
  return getTauriBridge().createChannel<T>() as Channel<T>;
}

// Returns the primary desktop window control port.
export function getCurrentWindow(): TauriWindowPort {
  return getTauriBridge().getCurrentWindow();
}

// Generates a unique subscription identifier using the active bridge.
export function randomUUID(): string {
  return getTauriBridge().randomUUID();
}
